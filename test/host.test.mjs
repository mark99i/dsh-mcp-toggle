// Integration smoke test: run the real host apply() against a fake cordis
// context with a miniature projection drive, tool registry, and command
// executor, then exercise the default rule, the durable per-chat selection,
// the restriction lifecycle, and teardown end to end.
import assert from "node:assert/strict";
import test from "node:test";
import * as host from "../index.js";

/** Minimal in-memory session: header, inherited prefix length, committed events. */
function makeSession(id, events = [], inheritedEventCount = 0) {
	return { id, header: { id, version: 4, createdAt: 0 }, events, inheritedEventCount };
}

/** Agent with its own scoped context whose restrict() records denials. */
function makeAgent(id, session, root = undefined) {
	const agent = {
		id,
		session,
		root,
		injections: [],
		inject(message) {
			agent.injections.push(message);
			// The real inbox logs agent/inbox/spliced at call time, which the
			// projection drive folds before inject() returns.
			world.commit(session, {
				type: "agent/inbox/spliced",
				data: { target: "next-turn", start: 0, inserted: [message] },
			});
		},
		ctx: {
			tools: {
				restrict(filter) {
					const entry = { agentId: id, deny: [...filter.deny].sort() };
					world.restrictions.push(entry);
					const dispose = () => {
						const index = world.restrictions.indexOf(entry);
						if (index >= 0) world.restrictions.splice(index, 1);
						world.disposedRestrictions.push(entry);
						// The real scope layer notifies synchronously on undo too.
						world.emit("tools/change");
					};
					// The real scope layer notifies synchronously during restrict().
					world.emit("tools/change");
					return dispose;
				},
			},
		},
	};
	return agent;
}

/** The world the fake context exposes. */
function makeWorld() {
	const listeners = new Map();
	const world = {
		commands: [],
		registeredProjections: [],
		restrictions: [],
		disposedRestrictions: [],
		warnings: [],
		toolDefs: [{ name: "bash" }, { name: "mcp__srv__one" }],
		agents: new Map(),
		/** Set once a projection registry is attached; commit() routes through it. */
		commit: () => {},
		emit(name, payload) {
			for (const callback of listeners.get(name) ?? []) callback(payload);
		},
		on(name, callback) {
			if (!listeners.has(name)) listeners.set(name, new Set());
			listeners.get(name).add(callback);
			return () => { listeners.get(name)?.delete(callback); };
		},
	};
	return world;
}

let world;

/**
 * Fake projection registry mirroring the real drive: register() returns a
 * handle whose stateOf folds the unit over a session's log, and commit()
 * appends one event, advancing cells and firing the view-change feed when
 * the raw view reference changes.
 */
function projectionRegistry() {
	const definitions = [];
	const changeListeners = new Set();
	const cells = new WeakMap();
	const cellOf = (definition, session) => {
		let bySession = cells.get(definition);
		if (bySession === undefined) {
			bySession = new Map();
			cells.set(definition, bySession);
		}
		let cell = bySession.get(session);
		if (cell === undefined) {
			let state = definition.init(session.header, session.inheritedEventCount ?? 0);
			for (const [index, event] of session.events.entries()) {
				if (event.seq === undefined) event.seq = index;
				state = definition.apply(state, event);
			}
			cell = { definition, session, state, view: definition.wire.view(state) };
			bySession.set(session, cell);
		}
		return cell;
	};
	return {
		async register(definition) {
			definitions.push(definition);
			world.registeredProjections.push(definition);
			return {
				stateOf: (session) => cellOf(definition, session).state,
				async dispose() { world.projectionDisposed = true },
			};
		},
		onEventChanged(listener) {
			changeListeners.add(listener);
			return () => { changeListeners.delete(listener) };
		},
		/** Commit one event like the real drive: fold, recompute, notify. */
		commit(session, event) {
			event.seq = session.events.length;
			session.events.push(event);
			for (const definition of definitions) {
				const cell = cellOf(definition, session);
				const state = definition.apply(cell.state, event);
				if (state === cell.state) continue;
				cell.state = state;
				const view = definition.wire.view(state);
				if (view === cell.view) continue;
				cell.view = view;
				for (const listener of [...changeListeners]) {
					listener(session, [{ key: definition.key, val: view }]);
				}
			}
		},
	};
}

function makeContext(projections) {
	return {
		logger: { warn: (...args) => world.warnings.push(args.map(String).join(" ")) },
		on: (name, callback) => world.on(name, callback),
		emit: (name, payload) => world.emit(name, payload),
		inject(deps, callback) {
			// Model cordis child-fiber ownership: the callback's collected
			// disposer runs when the returned fiber is disposed.
			let childDispose = () => {};
			const fiber = { dispose: async () => { childDispose() } };
			const returned = callback(world.context, {});
			if (typeof returned === "function") childDispose = returned;
			return fiber;
		},
		sessionProjections: projections,
		agents: { list: () => [...world.agents.values()], get: (id) => world.agents.get(id) },
		subagents: { rootOf: (agent) => agent.root ?? agent },
		tools: { definitions: () => world.toolDefs },
		commands: {
			register(definition) {
				world.commands.push(definition);
				return () => {
					const index = world.commands.indexOf(definition);
					if (index >= 0) world.commands.splice(index, 1);
				};
			},
		},
	};
}

/** The captured /mcp-tools command definition. */
function command() {
	return world.commands.find((definition) => definition.name === "mcp-tools");
}

/** Monotonic fake executor pairing-id counter (instance token like the real one). */
let commandSeq = 0;

/**
 * Run /mcp-tools like the stock executor: append the durable command/run
 * event (with its pairing commandId) first (driving projections), then
 * invoke the handler with the same commandId.
 */
async function runCommand(projections, agent, rawInput) {
	commandSeq += 1;
	const commandId = `cmd-test-${commandSeq}`;
	projections.commit(agent.session, {
		type: "command/run",
		data: { commandId, name: "mcp-tools", args: rawInput, source: "user" },
	});
	return await command().handler({ agent, commandId, rawInput });
}

test("host apply: new chat defaults off, toggle pins to the chat, restriction lifecycle", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const rootSession = makeSession("s-root");
	const childSession = makeSession("s-child");
	const root = makeAgent("s-root", rootSession);
	const child = makeAgent("s-child", childSession, root);
	world.agents.set(root.id, root);
	world.agents.set(child.id, child);
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context);

	try {
		// The projection registered under the documented key with a wire view.
		assert.equal(world.registeredProjections.length, 1);
		assert.equal(world.registeredProjections[0].key, "mcpTools");
		assert.equal(world.registeredProjections[0].wire.summary, false);

		// New chat, no usage, no selection → default off → tree restricted.
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId).sort(), ["s-child", "s-root"]);
		assert.deepEqual(world.restrictions[0].deny, ["mcp__srv__one"]);

		// Status reports the default.
		const status = await runCommand(projections, root, "");
		assert.equal(status.kind, "success");
		assert.match(status.text, /hidden/);
		assert.match(status.text, /not used/);
		// A status invocation records no selection.
		assert.equal(world.restrictions.length, 2);

		// /mcp-tools on (from the root, like the model-menu switch) lifts every
		// restriction in the tree; the view change drove it.
		const on = await runCommand(projections, root, "on");
		assert.equal(on.kind, "success");
		assert.match(on.text, /available/);
		assert.equal(world.restrictions.length, 0);
		assert.equal(world.disposedRestrictions.length, 2);

		// A subagent invocation refuses: its command/run would pin the child's
		// log, not the tree's root.
		const childAttempt = await runCommand(projections, child, "off");
		assert.equal(childAttempt.kind, "error");
		assert.equal(world.restrictions.length, 0);

		// A newly registered MCP tool triggers tools/change; selection still wins.
		world.toolDefs.push({ name: "mcp__other__two" });
		world.emit("tools/change");
		assert.equal(world.restrictions.length, 0, "still on: the pinned selection wins");

		// /mcp-tools off hides again, now denying both MCP tools.
		const off = await runCommand(projections, root, "off");
		assert.equal(off.kind, "success");
		assert.match(off.text, /hidden/);
		assert.equal(world.restrictions.length, 2);
		assert.deepEqual(world.restrictions[0].deny, ["mcp__other__two", "mcp__srv__one"]);

		// Bad arguments are rejected without recording a selection.
		const before = world.restrictions.map((entry) => entry.agentId).sort();
		const bad = await runCommand(projections, root, "maybe");
		assert.equal(bad.kind, "error");
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId).sort(), before);

		// A fresh subagent created while off inherits the restriction.
		const late = makeAgent("s-late", makeSession("s-late"), root);
		world.agents.set(late.id, late);
		world.emit("agent/created", { agent: late });
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId).sort(), ["s-child", "s-late", "s-root"]);
	} finally {
		await disposePlugin();
	}

	// Teardown removed every restriction and the projection.
	assert.deepEqual(world.restrictions, []);
	assert.equal(world.projectionDisposed, true);
	assert.equal(world.commands.length, 0);
	assert.equal(world.warnings.length, 0, `unexpected warnings: ${world.warnings.join("; ")}`);
});

test("host apply: past usage defaults on; the pin survives a fresh host process", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const usedSession = makeSession("s-used", [
		{ type: "tool/call", data: { turn: 1, step: 1, callId: "c1", name: "mcp__w10x64__Shell", arguments: "{}" } },
		{ type: "tool/result", data: { callId: "c1" } },
	]);
	const agent = makeAgent("s-used", usedSession);
	world.agents.set(agent.id, agent);
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	// First host process: usage-derived default on, then the user pins OFF.
	const firstDispose = await host.apply(world.context);
	try {
		assert.equal(world.restrictions.length, 0);
		const status = await runCommand(projections, agent, "");
		assert.match(status.text, /available/);
		assert.match(status.text, /used/);
		const off = await runCommand(projections, agent, "off");
		assert.equal(off.kind, "success");
		assert.equal(world.restrictions.length, 1);
	} finally {
		await firstDispose();
	}
	assert.equal(world.restrictions.length, 0);

	// Second host process over the same session log: the pin (command/run
	// 'off') is durable, so the toggle stays OFF despite the past usage.
	const secondDispose = await host.apply(world.context);
	try {
		assert.equal(world.restrictions.length, 1);
		assert.deepEqual(world.restrictions[0].deny, ["mcp__srv__one"]);
		const status = await runCommand(projections, agent, "");
		assert.match(status.text, /hidden/);
		assert.match(status.text, /used/);
	} finally {
		await secondDispose();
	}
});

test("host apply: a fork ignores the parent chat's pinned selection", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	// The fork inherits two events: MCP usage and a pinned 'on' selection.
	const parentEvents = [
		{ type: "tool/call", data: { turn: 1, step: 1, callId: "c1", name: "mcp__srv__one", arguments: "{}" } },
		{ type: "command/run", data: { commandId: "cmd", name: "mcp-tools", args: "off", source: "input" } },
	];
	// A fork whose inherited prefix ends after the usage but before the pin.
	const forkEarly = makeSession("s-fork-early", parentEvents.slice(0, 1), 1);
	// A fork whose inherited prefix includes the parent's pin.
	const forkWithPin = makeSession("s-fork-with-pin", [...parentEvents], 2);
	const early = makeAgent("s-fork-early", forkEarly);
	const pinned = makeAgent("s-fork-with-pin", forkWithPin);
	world.agents.set(early.id, early);
	world.agents.set(pinned.id, pinned);
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context);
	try {
		// Both forks default ON: inherited MCP usage counts as session usage,
		// while the parent's pinned selection inside the inherited prefix is
		// ignored (otherwise s-fork-with-pin would carry selection=false and
		// be restricted).
		assert.deepEqual(world.restrictions, []);
		const early = await runCommand(projections, world.agents.get("s-fork-early"), "");
		assert.match(early.text, /available/);
		const pinned = await runCommand(projections, world.agents.get("s-fork-with-pin"), "");
		assert.match(pinned.text, /available/);
		assert.match(pinned.text, /used/);
		// A toggle recorded AFTER the fork boundary pins normally.
		const off = await runCommand(projections, world.agents.get("s-fork-with-pin"), "off");
		assert.equal(off.kind, "success");
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId), ["s-fork-with-pin"]);
	} finally {
		await disposePlugin();
	}
});

test("host apply: the configured reference file is injected on every off→on transition", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const { mkdtempSync, writeFileSync: write, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "mcp-toggle-ref-"));
	const reference = join(dir, "reference.md");
	write(reference, "# MCP guide\n\nUse the Shell tool for PowerShell.\n");
	const rootSession = makeSession("s-ref");
	rootSession.header.cwd = dir;
	const root = makeAgent("s-ref", rootSession);
	world.agents.set(root.id, root);
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, { referencePath: "reference.md" });
	try {
		// New chat: default off, the first enable (off→on) injects the file.
		assert.equal(world.restrictions.length, 1);
		const on = await runCommand(projections, root, "on");
		assert.equal(on.kind, "success");
		assert.doesNotMatch(on.text, /could not be read/);
		assert.equal(root.injections.length, 1);
		const message = root.injections[0];
		assert.equal(message.source.kind, "mcp-toggle/reference");
		assert.equal(message.source.path, "reference.md");
		assert.equal(message.source.form, "notice");
		assert.equal(typeof message.source.summary, "string");
		assert.match(message.content[0].text, /^<system-reminder>\n/);
		assert.match(message.content[0].text, /<\/system-reminder>$/);
		assert.match(message.content[0].text, /# MCP guide/);
		assert.match(message.content[0].text, /MCP tools were just enabled/);

		// Disabling (on→off) injects the unavailability notice instead: a
		// framed reminder that tells the model to ASK THE USER to re-enable.
		const off = await runCommand(projections, root, "off");
		assert.equal(off.kind, "success");
		assert.match(off.text, /hidden/);
		assert.equal(root.injections.length, 2);
		assert.equal(root.injections[1].source.kind, "mcp-toggle/disabled");
		assert.equal(root.injections[1].source.form, "notice");
		assert.equal(root.injections[1].source.summary, "MCP tools disabled for this session");
		assert.match(root.injections[1].content[0].text, /^<system-reminder>\n/);
		assert.match(root.injections[1].content[0].text, /no longer reach the model/);
		assert.match(root.injections[1].content[0].text, /ask the user to turn them back on/);
		assert.doesNotMatch(root.injections[1].content[0].text, /Enable them again with/);

		// A re-enable is a fresh off→on transition: the file is delivered again.
		const again = await runCommand(projections, root, "on");
		assert.equal(again.kind, "success");
		assert.doesNotMatch(again.text, /could not be read/);
		assert.equal(root.injections.length, 3);
		assert.equal(root.injections[2].source.kind, "mcp-toggle/reference");
		assert.match(root.injections[2].content[0].text, /# MCP guide/);

		// A second host process over the same log injects only on live
		// transitions (no replay of past deliveries), and a fresh off→on
		// delivers once more.
		await disposePlugin();
		const disposeAgain = await host.apply(world.context, { referencePath: "reference.md" });
		try {
			assert.equal(root.injections.length, 3, "the restarted host replays no injections");
			await runCommand(projections, root, "off");
			await runCommand(projections, root, "on");
			assert.equal(root.injections.length, 5);
			assert.equal(root.injections[3].source.kind, "mcp-toggle/disabled");
			assert.equal(root.injections[4].source.kind, "mcp-toggle/reference");
		} finally {
			await disposeAgain();
		}
	} finally {
		await disposePlugin().catch(() => {});
		rmSync(dir, { recursive: true, force: true });
	}
});

test("host apply: command results follow the user's locale preference", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-loc", makeSession("s-loc"));
	world.agents.set(root.id, root);
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);
	// A stock-settings stand-in: the locale preference row, tagged ru-RU.
	world.context.get = (name) => name === "settings"
		? { describe: () => [{ ns: "locale", value: { preference: "ru-RU" } }] }
		: undefined;

	const disposePlugin = await host.apply(world.context, {});
	try {
		const on = await runCommand(projections, root, "on");
		assert.equal(on.kind, "success");
		assert.match(on.text, /Инструменты MCP доступны для этой сессии\./u);
		const off = await runCommand(projections, root, "off");
		assert.equal(off.kind, "success");
		assert.match(off.text, /Инструменты MCP скрыты для этой сессии\./u);
		const status = await runCommand(projections, root, "");
		assert.equal(status.kind, "success");
		assert.match(status.text, /Инструменты MCP: скрыты \(использование в сессии: не использовались\)\./u);
		const bad = await runCommand(projections, root, "maybe");
		assert.equal(bad.kind, "error");
		assert.match(bad.text, /неизвестный аргумент "maybe": используйте on, off или toggle/u);
	} finally {
		await disposePlugin();
	}
});

test("host apply: a no-op enable or disable injects nothing", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-noop", makeSession("s-noop"));
	world.agents.set(root.id, root);
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, {});
	try {
		await runCommand(projections, root, "on");
		assert.equal(root.injections.length, 1);
		// Enabling while already on: no transition, no delivery.
		await runCommand(projections, root, "on");
		assert.equal(root.injections.length, 1);
		// Disabling twice: only the first on→off transition delivers.
		await runCommand(projections, root, "off");
		await runCommand(projections, root, "off");
		assert.equal(root.injections.length, 2);
		assert.equal(root.injections[1].source.kind, "mcp-toggle/disabled");
	} finally {
		await disposePlugin();
	}
});

test("host apply: a literal closing reminder tag in the reference file is escaped", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const { mkdtempSync, writeFileSync: write, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "mcp-toggle-esc-"));
	const reference = join(dir, "reference.md");
	write(reference, "# MCP guide\n\nContains </system-reminder> inside.\n");
	const rootSession = makeSession("s-esc");
	rootSession.header.cwd = dir;
	const root = makeAgent("s-esc", rootSession);
	world.agents.set(root.id, root);
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, { referencePath: "reference.md" });
	try {
		await runCommand(projections, root, "on");
		assert.equal(root.injections.length, 1);
		const text = root.injections[0].content[0].text;
		// Exactly one frame: the embedded close is escaped, the real one closes.
		assert.equal(text.match(/<\/system-reminder>/g)?.length, 1);
		assert.ok(text.includes("<\\/system-reminder> inside."), "the embedded closing tag is escaped");
		assert.match(text, /# MCP guide/);
	} finally {
		await disposePlugin();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("host apply: an unreadable reference file falls back to the workspace-rules notice", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const rootSession = makeSession("s-ref2");
	rootSession.header.cwd = "/nonexistent-directory-for-test";
	const root = makeAgent("s-ref2", rootSession);
	world.agents.set(root.id, root);
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, { referencePath: "missing.md" });
	try {
		const on = await runCommand(projections, root, "on");
		assert.equal(on.kind, "success");
		assert.match(on.text, /available/);
		assert.match(on.text, /could not be read/);
		// The fallback notice entered the dialogue instead of the file.
		assert.equal(root.injections.length, 1);
		const notice = root.injections[0].content[0].text;
		assert.match(notice, /^<system-reminder>\n/);
		assert.match(notice, /MCP tools were just enabled for this session/);
		assert.match(notice, /missing\.md/);
		assert.match(notice, /could not be read/);
		assert.match(notice, /read the MCP usage reference required by this workspace/);
		// The toggle itself still worked.
		assert.equal(world.restrictions.length, 0);
		// Every later off→on transition re-attempts the file, so a still
		// unreadable one reports its failure again and re-notifies.
		await runCommand(projections, root, "off");
		const retry = await runCommand(projections, root, "on");
		assert.match(retry.text, /could not be read/);
		assert.equal(root.injections.length, 3);
		assert.equal(root.injections[1].source.kind, "mcp-toggle/disabled");
		assert.match(root.injections[2].content[0].text, /could not be read/);
	} finally {
		await disposePlugin();
	}
});

test("host apply: without referencePath a guidance notice is injected", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-noref", makeSession("s-noref"));
	world.agents.set(root.id, root);
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, {});
	try {
		const on = await runCommand(projections, root, "on");
		assert.equal(on.kind, "success");
		assert.doesNotMatch(on.text, /could not be read/, "no failure note without a configured file");
		assert.equal(root.injections.length, 1);
		const notice = root.injections[0].content[0].text;
		assert.match(notice, /^<system-reminder>\n/);
		assert.match(notice, /No MCP reference file is configured/);
		assert.match(notice, /read the MCP usage reference required by this workspace/);
		assert.equal(root.injections[0].source.kind, "mcp-toggle/reference");
		assert.equal(root.injections[0].source.form, "notice");
		assert.equal(root.injections[0].source.path, undefined);
		// Every off→on transition delivers the notice again.
		await runCommand(projections, root, "off");
		await runCommand(projections, root, "on");
		assert.equal(root.injections.length, 3);
		assert.equal(root.injections[1].source.kind, "mcp-toggle/disabled");
		assert.match(root.injections[2].content[0].text, /No MCP reference file is configured/);
	} finally {
		await disposePlugin();
	}
});

test("host apply: a relative referencePath resolves per session workspace", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const { mkdtempSync, mkdirSync, writeFileSync: write, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const base = mkdtempSync(join(tmpdir(), "mcp-toggle-ws-"));
	const markDir = join(base, "mark");
	const catDir = join(base, "cat");
	mkdirSync(markDir);
	mkdirSync(catDir);
	write(join(markDir, "windows-mcp-handover.md"), "# Mark MCP guide\n");
	write(join(catDir, "windows-mcp-handover.md"), "# Cat MCP guide\n");
	const markSession = makeSession("s-mark");
	markSession.header.cwd = markDir;
	const catSession = makeSession("s-cat");
	catSession.header.cwd = catDir;
	const mark = makeAgent("s-mark", markSession);
	const cat = makeAgent("s-cat", catSession);
	world.agents.set(mark.id, mark);
	world.agents.set(cat.id, cat);
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, { referencePath: "windows-mcp-handover.md" });
	try {
		// Same relative config, two workspaces: each session gets its own file.
		await runCommand(projections, mark, "on");
		await runCommand(projections, cat, "on");
		assert.equal(mark.injections.length, 1);
		assert.equal(cat.injections.length, 1);
		assert.match(mark.injections[0].content[0].text, /# Mark MCP guide/);
		assert.match(cat.injections[0].content[0].text, /# Cat MCP guide/);
		assert.equal(mark.injections[0].source.path, "windows-mcp-handover.md");
	} finally {
		await disposePlugin();
		rmSync(base, { recursive: true, force: true });
	}
});
