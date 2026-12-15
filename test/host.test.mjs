// Integration smoke test: run the real host apply() against a fake cordis
// context with a miniature projection drive, tool registry, and command
// executor, then exercise the default rule, the durable per-chat selection,
// the restriction lifecycle, and teardown end to end.
import assert from "node:assert/strict";
import test from "node:test";
import * as host from "../index.js";

// Pin config-driven groups for the whole suite, whatever the dev-only
// test-mode flag in the module currently says.
host.setTestGroups(false);

/** Minimal in-memory session: header, inherited prefix length, committed events. */
function makeSession(id, events = [], inheritedEventCount = 0) {
	return { id, header: { id, version: 4, createdAt: 0 }, events, inheritedEventCount };
}

/** Agent with its own scoped context whose restrict() records denials. */
function makeAgent(id, session, root = undefined) {
	// The Session header is the durable root/child classification the plugin
	// reads (agent/session resume never loses it).
	if (root !== undefined) session.header.origin = "subagent";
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
			// Scoped-event surface: the real agent ctx carries its own listeners.
			on: (name, callback) => world.on(name, callback),
		},
	};
	return agent;
}

/** The world the fake context exposes. */
function makeWorld() {
	const listeners = new Map();
	const world = {
		commands: [],
		tools: [],
		/** Tool-registry API the fake exposes: 0.3 `names()` (default) or 0.2 `definitions()`. */
		toolsApi: "names",
		names: new Map(),
		/** Optional fake mcpManager service; undefined means not mounted. */
		mcpManager: undefined,
		/** Session ids whose projection state read throws (strict-read failure). */
		stateOfThrows: new Set(),
		registeredProjections: [],
		restrictions: [],
		disposedRestrictions: [],
		warnings: [],
		toolDefs: [{ name: "bash" }, { name: "mcp__srv__one" }],
		agents: new Map(),
		/** Set once a projection registry is attached; commit() routes through it. */
		commit: () => {},
		emit(name, payload, ...rest) {
			for (const callback of listeners.get(name) ?? []) callback(payload, ...rest);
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
				stateOf: (session) => {
					if (world.stateOfThrows?.has(session?.id)) throw new Error("projection state is unreadable");
					return cellOf(definition, session).state;
				},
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
		get: (name) => (name === "mcpManager" ? world.mcpManager : undefined),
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
		subagents: {
			rootOf: (agent) => agent.root ?? agent,
			async resolveName(caller, name, signal) {
				const id = world.names.get(name);
				const target = id === undefined ? undefined : world.agents.get(id);
				if (target === undefined || (target.root ?? target) !== (caller.root ?? caller)) {
					throw new Error(`no teammate named "${name}"`);
				}
				return id;
			},
		},
		tools: {
			...(world.toolsApi === "definitions"
				? { definitions: () => world.toolDefs }
				: {
					// 0.3 ToolRegistry: names(scope) → { restrictable, known }, before restrictions.
					names: () => {
						const names = new Set(world.toolDefs.map((definition) => definition.name));
						return { known: names, restrictable: new Set(names) };
					},
				}),
			register(definition) {
				world.tools.push(definition);
				return () => {
					const index = world.tools.indexOf(definition);
					if (index >= 0) world.tools.splice(index, 1);
				};
			},
		},
		commands: {
			register(definition) {
				world.commands.push(definition);
				return () => {
					const index = world.commands.indexOf(definition);
					if (index >= 0) world.commands.splice(index, 1);
				};
			},
			/** The stock executor surface the lead tool drives: append the
			 * durable command/run (with its pairing commandId) into the TARGET
			 * session's log, then run the handler with the same commandId. */
			async execute(agent, line, submittedAttachments, signal) {
				const definition = command();
				const match = /^\/mcp-tools\b\s*(.*)$/s.exec(line);
				if (definition === undefined || match === null) return undefined;
				commandSeq += 1;
				const commandId = `cmd-test-${commandSeq}`;
				world.commit(agent.session, {
					type: "command/run",
					data: { commandId, name: "mcp-tools", args: match[1] ?? "", source: "user" },
				});
				const result = await definition.handler({ agent, commandId, rawInput: match[1] ?? "" });
				return { commandId, result };
			},
		},
	};
}

/** The captured /mcp-tools command definition. */
function command() {
	return world.commands.find((definition) => definition.name === "mcp-tools");
}

/** The captured mcp_availability tool definition. */
function leadTool() {
	return world.tools.find((definition) => definition.name === "mcp_availability");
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

		// /mcp-tools on (from the root, like the model-menu switch) lifts the
		// ROOT's restriction only: the unpinned teammate never inherits it.
		const on = await runCommand(projections, root, "on");
		assert.equal(on.kind, "success");
		assert.match(on.text, /available/);
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId), ["s-child"]);

		// A subagent invocation pins the CHILD's own value off: still restricted.
		const childAttempt = await runCommand(projections, child, "off");
		assert.equal(childAttempt.kind, "success");
		assert.match(childAttempt.text, /hidden/);
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId), ["s-child"]);

		// A newly registered MCP tool triggers tools/change; selections win.
		world.toolDefs.push({ name: "mcp__other__two" });
		world.emit("tools/change");
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId), ["s-child"]);
		assert.deepEqual(world.restrictions[0].deny, ["mcp__other__two", "mcp__srv__one"]);

		// /mcp-tools off on the root hides it too; the child keeps its own pin.
		const off = await runCommand(projections, root, "off");
		assert.equal(off.kind, "success");
		assert.match(off.text, /hidden/);
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId).sort(), ["s-child", "s-root"]);
		assert.deepEqual(world.restrictions[0].deny, ["mcp__other__two", "mcp__srv__one"]);

		// Bad arguments are rejected without recording a selection.
		const before = world.restrictions.map((entry) => entry.agentId).sort();
		const bad = await runCommand(projections, root, "maybe");
		assert.equal(bad.kind, "error");
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId).sort(), before);

		// A fresh subagent is restricted too (own authority, no inheritance).
		const late = makeAgent("s-late", makeSession("s-late"), root);
		world.agents.set(late.id, late);
		world.emit("agent/created", { agent: late });
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId).sort(), ["s-child", "s-late", "s-root"]);
	} finally {
		await disposePlugin();
	}

	// Teardown removed every restriction, the projection, and both registrations.
	assert.deepEqual(world.restrictions, []);
	assert.equal(world.projectionDisposed, true);
	assert.equal(world.commands.length, 0);
	assert.equal(world.tools.length, 0);
	assert.equal(world.warnings.length, 0, `unexpected warnings: ${world.warnings.join("; ")}`);
});

test("host apply: the MCP names come from tools.names() on 0.3 and tools.definitions() on 0.2", async () => {
	// 0.3 removed definitions(); 0.2 has no names(). Both registry shapes must
	// drive the same deny set, and only the names()/definitions() surface
	// actually present on ctx.tools may be called.
	for (const toolsApi of ["names", "definitions"]) {
		world = makeWorld();
		world.toolsApi = toolsApi;
		world.toolDefs = [{ name: "bash" }, { name: "mcp__srv__one" }, { name: "mcp__other__two" }];
		const projections = projectionRegistry();
		const session = makeSession(`s-api-${toolsApi}`);
		const root = makeAgent(session.id, session);
		world.agents.set(root.id, root);
		world.commit = (session, event) => projections.commit(session, event);
		world.context = makeContext(projections);
		const disposePlugin = await host.apply(world.context);
		try {
			// Off by default: every MCP tool is denied, non-MCP tools are left alone.
			const entry = world.restrictions.find((item) => item.agentId === root.id);
			assert.ok(entry !== undefined, `${toolsApi}: the agent is restricted`);
			assert.deepEqual(entry.deny, ["mcp__other__two", "mcp__srv__one"], `${toolsApi}: deny set`);
			// A new tool from either registry reaches the next reconcile.
			world.toolDefs.push({ name: "mcp__added__three" });
			world.emit("tools/change");
			assert.deepEqual(world.restrictions.find((item) => item.agentId === root.id).deny, ["mcp__added__three", "mcp__other__two", "mcp__srv__one"], `${toolsApi}: added tool denied`);
		} finally {
			await disposePlugin();
		}
	}
});

test("host apply: no ceiling — a child chat can enable itself while the lead stays off", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-root2", makeSession("s-root2"));
	const child = makeAgent("s-child2", makeSession("s-child2"), root);
	world.agents.set(root.id, root);
	world.agents.set(child.id, child);
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context);
	try {
		// Default off for the whole tree.
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId).sort(), ["s-child2", "s-root2"]);
		// The child chat pins its OWN value on: only the child is lifted.
		const on = await runCommand(projections, child, "on");
		assert.equal(on.kind, "success");
		assert.match(on.text, /available/);
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId), ["s-root2"]);
		// The child received the enable guidance in its own dialogue.
		assert.equal(child.injections.length, 1);
		assert.match(child.injections[0].content[0].text, /MCP tools were just enabled/);
		// The lead's status still reports hidden for itself.
		const status = await runCommand(projections, root, "");
		assert.match(status.text, /hidden/);
	} finally {
		await disposePlugin();
	}
});

test("host apply: teammates never inherit the lead pin; each chat is its own authority", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-root3", makeSession("s-root3"));
	const first = makeAgent("s-first", makeSession("s-first"), root);
	world.agents.set(root.id, root);
	world.agents.set(first.id, first);
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context);
	try {
		// The lead enables sheets for itself: the unpinned teammate stays OFF
		// (deny all live MCP tools), it does not inherit the lead's ON.
		await runCommand(projections, root, "on");
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId), ["s-first"]);
		assert.deepEqual(world.restrictions[0].deny, ["mcp__srv__one"]);
		// A teammate born later is also OFF, never inheriting the lead's ON.
		const late = makeAgent("s-late3", makeSession("s-late3"), root);
		world.agents.set(late.id, late);
		world.emit("agent/created", { agent: late });
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId).sort(), ["s-first", "s-late3"]);
		// An explicit pin in the teammate's own chat is what grants it.
		await runCommand(projections, late, "on");
		assert.equal(world.restrictions.some((entry) => entry.agentId === "s-late3"), false);
	} finally {
		await disposePlugin();
	}
});

test("host apply: the mcp_availability tool lets the lead read and grant a teammate by group", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-lead", makeSession("s-lead"));
	const cat = makeAgent("s-cat", makeSession("s-cat"), root);
	world.agents.set(root.id, root);
	world.agents.set(cat.id, cat);
	world.names.set("cat", "s-cat");
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, {
		groups: [{ id: "w-latest", servers: ["srv"], leadGrantable: true }],
	});
	try {
		const tool = leadTool();
		assert.ok(tool !== undefined, "the lead tool is registered");
		const signal = new AbortController().signal;
		// Default off everywhere; the lead reads the teammate first.
		const read = await tool.execute({ session: "cat" }, { agent: root, signal });
		assert.equal(read.ok, true);
		assert.match(read.message, /MCP availability for "cat"/);
		assert.match(read.message, /- w-latest \(srv\): off/);
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId).sort(), ["s-cat", "s-lead"]);
		// Grant the group: only the teammate is lifted, the guidance rides it.
		const granted = await tool.execute({ session: "cat", allow: ["w-latest"] }, { agent: root, signal });
		assert.equal(granted.ok, true);
		assert.match(granted.message, /available/);
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId), ["s-lead"]);
		assert.equal(cat.injections.length, 1);
		assert.equal(cat.injections[0].source.kind, "mcp-toggle/reference");
		assert.match(cat.injections[0].content[0].text, /MCP tools were just enabled/);
		// The read now lists the group as on.
		const readOn = await tool.execute({ session: "cat" }, { agent: root, signal });
		assert.match(readOn.message, /- w-latest \(srv\): on/);
		// Disabling the teammate hides it again and notifies it.
		const disabled = await tool.execute({ session: "cat", allow: [] }, { agent: root, signal });
		assert.equal(disabled.ok, true);
		assert.match(disabled.message, /hidden/);
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId).sort(), ["s-cat", "s-lead"]);
		assert.equal(cat.injections.length, 2);
		assert.equal(cat.injections[1].source.kind, "mcp-toggle/disabled");
		assert.match(cat.injections[1].content[0].text, /no longer reach the model/);
	} finally {
		await disposePlugin();
	}
});

test("host apply: the mcp_availability tool refuses non-lead callers, foreign targets, and bad arguments", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-lead2", makeSession("s-lead2"));
	const child = makeAgent("s-member", makeSession("s-member"), root);
	const stranger = makeAgent("s-stranger", makeSession("s-stranger"));
	world.agents.set(root.id, root);
	world.agents.set(child.id, child);
	world.agents.set(stranger.id, stranger);
	world.names.set("cat", "s-member");
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, {
		groups: [{ id: "w-latest", servers: ["srv"], leadGrantable: true }],
	});
	try {
		const tool = leadTool();
		const signal = new AbortController().signal;
		// A teammate (non-root caller) cannot use the tool to write.
		const byChild = await tool.execute({ session: "cat", allow: ["w-latest"] }, { agent: child, signal });
		assert.equal(byChild.ok, false);
		assert.match(byChild.message, /only the lead can change/);
		assert.match(byChild.message, /ask the lead/);
		// A teammate cannot read or manage other sessions.
		const byChildOther = await tool.execute({ session: "s-lead2" }, { agent: child, signal });
		assert.equal(byChildOther.ok, false);
		assert.match(byChildOther.message, /only the lead may read or manage/);
		// A live session outside the caller's tree is refused.
		const foreign = await tool.execute({ session: "s-stranger", allow: ["w-latest"] }, { agent: root, signal });
		assert.equal(foreign.ok, false);
		assert.match(foreign.message, /not a member/);
		// Unknown teammate names are refused.
		const ghost = await tool.execute({ session: "ghost", allow: ["w-latest"] }, { agent: root, signal });
		assert.equal(ghost.ok, false);
		assert.match(ghost.message, /no live teammate/);
		// Malformed arguments are refused without touching anything.
		const badArgs = await tool.execute({ session: "", allow: "yes" }, { agent: root, signal });
		assert.equal(badArgs.ok, false);
		assert.match(badArgs.message, /invalid arguments/);
		// The lead cannot target itself: its own availability is user-controlled,
		// and the refusal reports the current value.
		const self = await tool.execute({ session: "s-lead2" }, { agent: root, signal });
		assert.equal(self.ok, false);
		assert.match(self.message, /user-controlled/);
		assert.match(self.message, /currently off/);
		// Unknown tokens are refused with the known-token list.
		const unknown = await tool.execute({ session: "cat", allow: ["ghost"] }, { agent: root, signal });
		assert.equal(unknown.ok, false);
		assert.match(unknown.message, /unknown group or server: ghost/);
		// Ungrouped live servers are user-only for the tool.
		world.toolDefs.push({ name: "mcp__other__two" });
		const ungrouped = await tool.execute({ session: "cat", allow: ["other"] }, { agent: root, signal });
		assert.equal(ungrouped.ok, false);
		assert.match(ungrouped.message, /user-controlled servers/);
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId).sort(), ["s-lead2", "s-member", "s-stranger"]);
		assert.equal(child.injections.length, 0);
	} finally {
		await disposePlugin();
	}
});

test("host apply: past usage defaults on; the pin survives a fresh host process", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const usedSession = makeSession("s-used", [
		{ type: "tool/call", data: { turn: 1, step: 1, callId: "c1", name: "mcp__srv__one", arguments: "{}" } },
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
		// The disabled notice names what was available before the change.
		assert.match(root.injections[1].content[0].text, /previously available: srv/);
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
		assert.match(bad.text, /неизвестная группа или сервер: maybe/u);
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

test("host apply: a teammate reads its own status and is told to ask the lead", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-lead4", makeSession("s-lead4"));
	const child = makeAgent("s-member4", makeSession("s-member4"), root);
	world.agents.set(root.id, root);
	world.agents.set(child.id, child);
	world.names.set("lead", "s-lead4");
	world.names.set("cat", "s-member4");
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, {
		groups: [{ id: "w-latest", servers: ["srv"], leadGrantable: true }],
	});
	try {
		const tool = leadTool();
		const signal = new AbortController().signal;
		// Default off: the teammate's self-read reports its own status.
		const read = await tool.execute({ session: "cat" }, { agent: child, signal });
		assert.equal(read.ok, true);
		assert.match(read.message, /MCP availability for this session/);
		assert.match(read.message, /- w-latest \(srv\): off/);
		assert.match(read.message, /ask the lead/);
		// The lead grants the teammate: the self-read now reports on.
		await tool.execute({ session: "cat", allow: ["w-latest"] }, { agent: root, signal });
		const readOn = await tool.execute({ session: "cat" }, { agent: child, signal });
		assert.equal(readOn.ok, true);
		assert.match(readOn.message, /- w-latest \(srv\): on/);
		// A write attempt by the teammate is refused with the same instruction.
		const write = await tool.execute({ session: "cat", allow: [] }, { agent: child, signal });
		assert.equal(write.ok, false);
		assert.match(write.message, /only the lead/);
		assert.match(write.message, /ask the lead/);
		// The teammate cannot query the lead's own status either.
		const other = await tool.execute({ session: "lead" }, { agent: child, signal });
		assert.equal(other.ok, false);
		assert.match(other.message, /only the lead/);
	} finally {
		await disposePlugin();
	}
});

test("host apply: per-device grants via the command pin partial server sets", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-root9", makeSession("s-root9"));
	const child = makeAgent("s-child9", makeSession("s-child9"), root);
	world.agents.set(root.id, root);
	world.agents.set(child.id, child);
	world.toolDefs.push({ name: "mcp__other__two" });
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context);
	try {
		// Default off: every mcp tool is denied for the whole tree.
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId).sort(), ["s-child9", "s-root9"]);
		assert.deepEqual(world.restrictions[0].deny, ["mcp__other__two", "mcp__srv__one"]);
		// The child chat pins only one server for itself: the child stays
		// restricted, but its deny list shrinks to the other server.
		const partial = await runCommand(projections, child, "srv");
		assert.equal(partial.kind, "success");
		assert.match(partial.text, /available: srv/);
		const byAgent = new Map(world.restrictions.map((entry) => [entry.agentId, entry]));
		assert.deepEqual([...byAgent.keys()].sort(), ["s-child9", "s-root9"]);
		assert.deepEqual(byAgent.get("s-child9").deny, ["mcp__other__two"]);
		assert.deepEqual(byAgent.get("s-root9").deny, ["mcp__other__two", "mcp__srv__one"]);
		// The child got the enable guidance for its newly available server.
		assert.equal(child.injections.length, 1);
		assert.match(child.injections[0].content[0].text, /MCP tools were just enabled/);
	} finally {
		await disposePlugin();
	}
});

test("host apply: group pins re-resolve when the configuration changes", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-root10", makeSession("s-root10"));
	world.agents.set(root.id, root);
	world.toolDefs.push({ name: "mcp__other__two" });
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const groups = (servers) => ({ groups: [{ id: "w-latest", servers, leadGrantable: true }] });
	const first = await host.apply(world.context, groups(["srv", "other"]));
	try {
		const pinned = await runCommand(projections, root, "w-latest");
		assert.equal(pinned.kind, "success");
		assert.equal(world.restrictions.length, 0);
	} finally {
		await first();
	}
	assert.equal(world.restrictions.length, 0, "teardown lifted restrictions");

	// A fresh host process with a narrower w-latest re-folds the same log:
	// the pin token survives, its resolution shrinks.
	const second = await host.apply(world.context, groups(["srv"]));
	try {
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId), ["s-root10"]);
		assert.deepEqual(world.restrictions[0].deny, ["mcp__other__two"]);
		const status = await runCommand(projections, root, "");
		assert.match(status.text, /available: srv/);
	} finally {
		await second();
	}
});

test("host apply: a user-only group cannot be granted by the lead tool", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-lead5", makeSession("s-lead5"));
	const cat = makeAgent("s-cat5", makeSession("s-cat5"), root);
	world.agents.set(root.id, root);
	world.agents.set(cat.id, cat);
	world.names.set("cat", "s-cat5");
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, {
		groups: [{ id: "w-legacy", servers: ["srv"], leadGrantable: false }],
	});
	try {
		const signal = new AbortController().signal;
		const denied = await leadTool().execute({ session: "cat", allow: ["w-legacy"] }, { agent: root, signal });
		assert.equal(denied.ok, false);
		assert.match(denied.message, /user-controlled servers/);
		assert.match(denied.message, /srv/);
		// 'all' resolves to user-only servers too, so it is refused as well.
		const all = await leadTool().execute({ session: "cat", allow: ["all"] }, { agent: root, signal });
		assert.equal(all.ok, false);
		assert.match(all.message, /user-controlled servers/);
		// Nothing changed.
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId).sort(), ["s-cat5", "s-lead5"]);
	} finally {
		await disposePlugin();
	}
});

test("host apply: partial set changes deliver the detailed change notice both ways", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const rootSession = makeSession("s-root11");
	const root = makeAgent("s-root11", rootSession);
	world.agents.set(root.id, root);
	world.toolDefs.push({ name: "mcp__other__two" });
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context);
	try {
		// Enable one server, then grow: the change notice names the addition
		// and carries the MCP usage reference for the new server.
		await runCommand(projections, root, "srv");
		assert.equal(root.injections.length, 1);
		assert.equal(root.injections[0].source.kind, "mcp-toggle/reference");
		const grow = await runCommand(projections, root, "srv,other");
		assert.equal(grow.kind, "success");
		assert.equal(root.injections.length, 2);
		const growth = root.injections[1];
		assert.equal(growth.source.kind, "mcp-toggle/change");
		assert.match(growth.content[0].text, /Newly available: other/);
		assert.match(growth.content[0].text, /Still available: srv/);
		assert.doesNotMatch(growth.content[0].text, /Still available: other/);
		// The fallback guidance is a single non-duplicated sentence.
		assert.equal(growth.content[0].text.match(/Before calling any mcp__ tool/g)?.length, 1);
		assert.match(growth.content[0].text, /usage reference/);
		// Shrink back: the notice names the removal and whom to ask.
		const shrink = await runCommand(projections, root, "srv");
		assert.equal(shrink.kind, "success");
		assert.equal(root.injections.length, 3);
		const removal = root.injections[2];
		assert.equal(removal.source.kind, "mcp-toggle/change");
		assert.match(removal.content[0].text, /No longer available: other/);
		assert.match(removal.content[0].text, /Still available: srv/);
		assert.match(removal.content[0].text, /ask the user/);
		// The restrictions follow the partial set.
		assert.deepEqual(world.restrictions.map((entry) => entry.agentId), ["s-root11"]);
		assert.deepEqual(world.restrictions[0].deny, ["mcp__other__two"]);
	} finally {
		await disposePlugin();
	}
});

test("host apply: a group's own reference file overrides the global one", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const { mkdtempSync, writeFileSync: write, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "mcp-toggle-group-"));
	write(join(dir, "global.md"), "# Global guide\n");
	write(join(dir, "w7.md"), "# W7 handover\n");
	const rootSession = makeSession("s-group");
	rootSession.header.cwd = dir;
	const root = makeAgent("s-group", rootSession);
	world.agents.set(root.id, root);
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, {
		referencePath: "global.md",
		groups: [
			{ id: "w-latest", servers: ["srv"], leadGrantable: true },
			{ id: "w-legacy", servers: ["old"], leadGrantable: false, referencePath: "w7.md" },
		],
	});
	try {
		// Granting the group with its own file injects that file.
		const granted = await runCommand(projections, root, "w-legacy");
		assert.equal(granted.kind, "success");
		assert.equal(root.injections.length, 1);
		const message = root.injections[0];
		assert.equal(message.source.kind, "mcp-toggle/reference");
		assert.equal(message.source.path, "w7.md");
		assert.match(message.content[0].text, /# W7 handover/);
		assert.doesNotMatch(message.content[0].text, /# Global guide/);
		// The legacy servers are not live, so availability stays empty; the
		// reference still rode the off→(empty-set-with-a-pin) transition.
	} finally {
		await disposePlugin();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("host apply: legacy v2 logs fold identically under the v3 set model", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const usedSession = makeSession("s-legacy", [
		{ type: "tool/call", data: { turn: 1, step: 1, callId: "c1", name: "mcp__srv__one", arguments: "{}" } },
		{ type: "command/run", data: { commandId: "cmd-old", name: "mcp-tools", args: "on", source: "user" } },
	]);
	const agent = makeAgent("s-legacy", usedSession);
	world.agents.set(agent.id, agent);
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	// A fresh host process over the v2-era log: 'on' pins ['all'], so every
	// live server is available — byte-for-byte the v2 outcome.
	const disposePlugin = await host.apply(world.context);
	try {
		assert.equal(world.restrictions.length, 0);
		const status = await runCommand(projections, agent, "");
		assert.match(status.text, /available/);
		assert.match(status.text, /used/);
	} finally {
		await disposePlugin();
	}
});

test("host apply: the dev-only test-mode flag substitutes built-in groups", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-lead7", makeSession("s-lead7"));
	const cat = makeAgent("s-cat7", makeSession("s-cat7"), root);
	world.agents.set(root.id, root);
	world.agents.set(cat.id, cat);
	world.names.set("cat", "s-cat7");
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	host.setTestGroups(true, [{ id: "w-latest", servers: ["srv"], leadGrantable: true }]);
	try {
		const disposePlugin = await host.apply(world.context, {
			groups: [{ id: "from-config", servers: ["srv"], leadGrantable: true }],
		});
		try {
			const signal = new AbortController().signal;
			// The built-in group substitutes; the config group is unknown.
			const denied = await leadTool().execute({ session: "cat", allow: ["from-config"] }, { agent: root, signal });
			assert.equal(denied.ok, false);
			assert.match(denied.message, /unknown group or server: from-config/);
			const granted = await leadTool().execute({ session: "cat", allow: ["w-latest"] }, { agent: root, signal });
			assert.equal(granted.ok, true);
			assert.deepEqual(world.restrictions.map((entry) => entry.agentId), ["s-lead7"]);
		} finally {
			await disposePlugin();
		}
	} finally {
		host.setTestGroups(false);
	}
});

test("host apply: g:/s: tokens pin explicitly and disambiguate group vs server", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-lead8", makeSession("s-lead8"));
	const cat = makeAgent("s-cat8", makeSession("s-cat8"), root);
	world.agents.set(root.id, root);
	world.agents.set(cat.id, cat);
	world.names.set("cat", "s-cat8");
	// A group named exactly like a server: bare tokens resolve to the group,
	// s: names the server itself.
	world.toolDefs.push({ name: "mcp__shared__one" }, { name: "mcp__other__two" });
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, {
		groups: [{ id: "shared", servers: ["other"], leadGrantable: true }],
	});
	try {
		const signal = new AbortController().signal;
		// The explicit server form pins the server, not the like-named group.
		const serverPin = await runCommand(projections, root, "s:shared");
		assert.equal(serverPin.kind, "success");
		// shared (the server) is available; other (the group's server) and the
		// unrelated default srv are not.
		const byAgent = new Map(world.restrictions.map((entry) => [entry.agentId, entry]));
		assert.deepEqual(byAgent.get("s-lead8").deny, ["mcp__other__two", "mcp__srv__one"]);
		// The bare form resolves to the group instead.
		const groupPin = await runCommand(projections, root, "shared");
		assert.equal(groupPin.kind, "success");
		const after = new Map(world.restrictions.map((entry) => [entry.agentId, entry]));
		assert.deepEqual(after.get("s-lead8").deny, ["mcp__shared__one", "mcp__srv__one"]);
		// The lead tool accepts prefixed allow entries and refuses unknown ones.
		const granted = await leadTool().execute({ session: "cat", allow: ["g:shared"] }, { agent: root, signal });
		assert.equal(granted.ok, true);
		const catAfter = new Map(world.restrictions.map((entry) => [entry.agentId, entry]));
		assert.deepEqual(catAfter.get("s-cat8").deny, ["mcp__shared__one", "mcp__srv__one"]);
		const unknown = await leadTool().execute({ session: "cat", allow: ["g:ghost"] }, { agent: root, signal });
		assert.equal(unknown.ok, false);
		assert.match(unknown.message, /unknown group or server: g:ghost/);
	} finally {
		await disposePlugin();
	}
});

test("host apply: granting a server restarts manager-held recoverable instances", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const restarts = [];
	let fleet = [
		{ name: "srv", status: { state: "reconnecting", attempt: 3, maxAttempts: 10, nextRetryAtMs: 1, lastError: "fetch failed" } },
		{ name: "other", status: { state: "connected", toolCount: 5, connectedAt: 1 } },
	];
	world.mcpManager = {
		list: () => fleet,
		restart: async (name) => {
			restarts.push(name)
			fleet = fleet.map((view) => view.name === name
				? { ...view, status: { state: "connected", toolCount: 1, connectedAt: 2 } }
				: view)
		},
	};
	const root = makeAgent("s-lead9", makeSession("s-lead9"));
	world.agents.set(root.id, root);
	world.toolDefs.push({ name: "mcp__other__two" }, { name: "mcp__ghost__x" });
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context);
	try {
		// Enabling the reconnecting server recovers its manager instance;
		// the healthy and the manager-unknown (patch-row) ones stay untouched.
		const on = await runCommand(projections, root, "srv");
		assert.equal(on.kind, "success");
		const grow = await runCommand(projections, root, "srv,other,ghost");
		assert.equal(grow.kind, "success");
		await new Promise((done) => setTimeout(done, 20));
		assert.deepEqual(restarts, ["srv"]);
		assert.equal(world.warnings.length, 0, `unexpected warnings: ${world.warnings.join("; ")}`);
	} finally {
		await disposePlugin();
	}
});

test("host apply: a budget-exhausted manager server stays grantable and recovers", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const restarts = [];
	world.mcpManager = {
		list: () => [
			{ name: "srv", status: { state: "connected", toolCount: 1, connectedAt: 1 } },
			{ name: "dead", status: { state: "reconnecting", attempt: 10, maxAttempts: 10, nextRetryAtMs: 1, lastError: "budget exhausted" } },
		],
		restart: async (name) => { restarts.push(name) },
	};
	const root = makeAgent("s-lead10", makeSession("s-lead10"));
	const cat = makeAgent("s-cat10", makeSession("s-cat10"), root);
	world.agents.set(root.id, root);
	world.agents.set(cat.id, cat);
	world.names.set("cat", "s-cat10");
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, {
		groups: [{ id: "w-latest", servers: ["srv", "dead"], leadGrantable: true }],
	});
	try {
		const signal = new AbortController().signal;
		// 'dead' has no live tools, but the manager fleet keeps it a known,
		// grantable token (it is inside the grantable w-latest group).
		const granted = await leadTool().execute({ session: "cat", allow: ["s:dead"] }, { agent: root, signal });
		assert.equal(granted.ok, true);
		assert.match(granted.message, /available: dead/);
		await new Promise((done) => setTimeout(done, 20));
		assert.deepEqual(restarts, ["dead"], "the grant restarted the exhausted instance");
		// The pin holds no dead tools yet (none exist); the teammate is
		// restricted only to the UNpinned srv tool.
		let byAgent = new Map(world.restrictions.map((entry) => [entry.agentId, entry]));
		assert.deepEqual([...byAgent.keys()].sort(), ["s-cat10", "s-lead10"]);
		assert.deepEqual(byAgent.get("s-cat10").deny, ["mcp__srv__one"]);
		// When the instance recovers and its tools register, the pinned
		// teammate receives them: dead's tool is NOT denied for it.
		world.toolDefs.push({ name: "mcp__dead__tool" });
		world.emit("tools/change");
		byAgent = new Map(world.restrictions.map((entry) => [entry.agentId, entry]));
		assert.deepEqual(byAgent.get("s-cat10").deny, ["mcp__srv__one"], "the recovered tool reaches the pinned teammate");
		assert.deepEqual(byAgent.get("s-lead10").deny, ["mcp__dead__tool", "mcp__srv__one"]);
	} finally {
		await disposePlugin();
	}
});

test("host apply: recovery covers servers kept by the grant, not only additions", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const restarts = [];
	world.mcpManager = {
		list: () => [
			{ name: "srv", status: { state: "connected", toolCount: 1, connectedAt: 1 } },
			{ name: "dead", status: { state: "reconnecting", attempt: 10, maxAttempts: 10, nextRetryAtMs: 1, lastError: "budget exhausted" } },
		],
		restart: async (name) => { restarts.push(name) },
	};
	// The session has USED both servers before, so a pin containing them is
	// not "newly available" — the recovery must still cover the dead one.
	const rootSession = makeSession("s-lead11", [
		{ type: "tool/call", data: { turn: 1, step: 1, callId: "c1", name: "mcp__srv__one", arguments: "{}" } },
		{ type: "tool/call", data: { turn: 1, step: 2, callId: "c2", name: "mcp__dead__tool", arguments: "{}" } },
	]);
	const root = makeAgent("s-lead11", rootSession);
	world.agents.set(root.id, root);
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, {
		groups: [{ id: "w-all", servers: ["srv", "dead"], leadGrantable: true }],
	});
	try {
		// Default (usage) set = {srv, dead}; pinning srv,dead changes nothing
		// set-wise — but the dead instance still gets restarted.
		const pin = await runCommand(projections, root, "s:srv,s:dead");
		assert.equal(pin.kind, "success");
		await new Promise((done) => setTimeout(done, 20));
		assert.deepEqual(restarts, ["dead"], "kept-but-dead servers restart on the grant");
		// A shrink that keeps the dead server also recovers it.
		await runCommand(projections, root, "s:dead");
		await new Promise((done) => setTimeout(done, 20));
		assert.deepEqual(restarts, ["dead", "dead"]);
		// The healthy srv was never restarted.
		assert.equal(restarts.includes("srv"), false);
	} finally {
		await disposePlugin();
	}
});

test("host apply: a stale-connected stateless zombie is probed and restarted on grant", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const restarts = [];
	const probes = [];
	world.mcpManager = {
		list: () => [
			{ name: "zombie", status: { state: "connected", toolCount: 3, connectedAt: 1 } },
			{ name: "healthy", status: { state: "connected", toolCount: 5, connectedAt: 2 } },
		],
		probe: async (name) => {
			probes.push(name)
			return name === "zombie"
				? { ok: false, stage: "connect", message: "Connect Timeout", durationMs: 1 }
				: { ok: true, toolNames: [], truncated: false, durationMs: 1 }
		},
		restart: async (name) => { restarts.push(name) },
	};
	const root = makeAgent("s-lead12", makeSession("s-lead12"));
	world.agents.set(root.id, root);
	world.toolDefs.push({ name: "mcp__zombie__one" }, { name: "mcp__healthy__two" });
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, {
		groups: [{ id: "w-all", servers: ["zombie", "healthy"], leadGrantable: true }],
	});
	try {
		const pin = await runCommand(projections, root, "s:zombie,s:healthy");
		assert.equal(pin.kind, "success");
		await new Promise((done) => setTimeout(done, 20));
		// The zombie's stale `connected` is probed, found dead, restarted;
		// the genuinely healthy server is probed and left alone.
		assert.deepEqual(probes.sort(), ["healthy", "zombie"]);
		assert.deepEqual(restarts, ["zombie"]);
		assert.equal(world.warnings.length, 0, `unexpected warnings: ${world.warnings.join("; ")}`);
	} finally {
		await disposePlugin();
	}
});

test("host apply: a rebuilt agent scope recovers its MCP restriction on the next step", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-lead13", makeSession("s-lead13"));
	const cat = makeAgent("s-cat13", makeSession("s-cat13"), root);
	world.agents.set(root.id, root);
	world.agents.set(cat.id, cat);
	world.names.set("cat", "s-cat13");
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);
	const catEntries = () => world.restrictions.filter((entry) => entry.agentId === cat.id);

	const disposePlugin = await host.apply(world.context);
	try {
		// Creation-time restriction: the teammate sees no MCP tools.
		world.emit("agent/created", { agent: cat });
		assert.equal(catEntries().length, 1);
		assert.deepEqual(catEntries()[0].deny, ["mcp__srv__one"]);

		// The teammate settles and is disposed: the agent/disposed
		// listener cleans the book immediately (no tools/change fires
		// after a disposal), and the restriction dies with the old scope.
		world.agents.delete(cat.id);
		world.emit("agent/disposed", { agent: cat });
		assert.ok(world.disposedRestrictions.some((entry) => entry.agentId === cat.id));
		const deadCount = catEntries().length;

		// The teammate is cold-resumed by a wake message: a FRESH agent
		// object under the same id (the scope is rebuilt), while the stale
		// book entry still points at the dead scope's disposer. The pre-step
		// hook must notice the identity change and re-restrict.
		const resumed = makeAgent(cat.id, cat.session, root);
		world.agents.set(cat.id, resumed);
		world.emit("agent/pre-step", { agent: resumed, messages: [] }, async () => ({ kind: "enter" }));
		await new Promise((done) => setImmediate(done));
		assert.equal(catEntries().length, deadCount + 1, "the step re-applied the restriction");
		assert.deepEqual(catEntries()[deadCount].deny, ["mcp__srv__one"]);
		assert.equal(world.warnings.length, 0, `unexpected warnings: ${world.warnings.join("; ")}`);
	} finally {
		await disposePlugin();
	}
});


test("host apply: a server pin resolves its group's reference file", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-lead14", makeSession("s-lead14"));
	world.agents.set(root.id, root);
	world.toolDefs.push({ name: "mcp__mark-pc__tool" }, { name: "mcp__srv__one" });
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, {
		referencePath: "",
		groups: [
			{ id: "vms", servers: ["srv"], leadGrantable: true, referencePath: "vms-handover.md" },
			{ id: "real", servers: ["mark-pc"], leadGrantable: false, referencePath: "real-handover.md" },
		],
	});
	try {
		// A single-server pin (clicking the server row in the window) must
		// still deliver the owning group's reference, not the empty global.
		const on = await runCommand(projections, root, "s:mark-pc");
		assert.equal(on.kind, "success");
		assert.equal(root.injections.length, 1);
		// The group's reference RESOLVED through the server pin (the test
		// world has no such file, so the notice names it as unreadable —
		// the empty-global fallback is what the bug produced instead).
		assert.match(root.injections[0].content[0].text, /reference file \(real-handover\.md\)/);
		assert.doesNotMatch(root.injections[0].content[0].text, /No MCP reference file is configured/);
		// A group pin keeps working.
		await runCommand(projections, root, "g:vms");
		assert.match(root.injections[1].content[0].text, /reference file \(vms-handover\.md\)/);
	} finally {
		await disposePlugin();
	}
});

test("host apply: a growth notice prefers the added servers' group reference", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-lead15", makeSession("s-lead15"));
	world.agents.set(root.id, root);
	world.toolDefs.push({ name: "mcp__mark-pc__tool" }, { name: "mcp__w10x64__tool" });
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, {
		referencePath: "",
		groups: [
			{ id: "vms", servers: ["w10x64"], leadGrantable: true, referencePath: "vms-handover.md" },
			{ id: "real", servers: ["mark-pc"], leadGrantable: false, referencePath: "real-handover.md" },
		],
	});
	try {
		// Pin the real-machine server first, then grow by the VM server: the
		// pin's first token is mark-pc, but the ADDED server is w10x64 — the
		// growth notice must carry the vms reference, not real's.
		await runCommand(projections, root, "s:mark-pc");
		const grow = await runCommand(projections, root, "s:mark-pc,s:w10x64");
		assert.equal(grow.kind, "success");
		const notice = root.injections[root.injections.length - 1];
		assert.match(notice.content[0].text, /Newly available: w10x64/);
		assert.match(notice.content[0].text, /reference file \(vms-handover\.md\)/);
		assert.doesNotMatch(notice.content[0].text, /real-handover\.md/);
	} finally {
		await disposePlugin();
	}
});

test("host apply: a teammate's granted usage never defaults the lead or a sibling on", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-lead16", makeSession("s-lead16"));
	const cat = makeAgent("s-cat16", makeSession("s-cat16"), root);
	const dog = makeAgent("s-dog16", makeSession("s-dog16"), root);
	world.agents.set(root.id, root);
	world.agents.set(cat.id, cat);
	world.agents.set(dog.id, dog);
	world.names.set("cat", "s-cat16");
	world.names.set("dog", "s-dog16");
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context, {
		groups: [{ id: "g", servers: ["srv"], leadGrantable: true }],
	});
	try {
		// The lead grants srv to the teammate; the teammate USES it.
		const granted = await leadTool().execute({ session: "cat", allow: ["srv"] }, { agent: root, signal: new AbortController().signal });
		assert.equal(granted.ok, true);
		world.commit(cat.session, {
			type: "tool/call",
			data: { turn: 1, step: 1, callId: "c1", name: "mcp__srv__one", arguments: "{}" },
		});
		// Observe the effective sets through the restrictions: deny-all-mcp
		// means the effective set is empty for that agent.
		const denyOf = (id) => world.restrictions.filter((entry) => entry.agentId === id).at(-1)?.deny;
		// The lead's own log records no usage and no pin: its fallback is its
		// OWN usage — empty. The teammate's usage must not leak upward.
		assert.deepEqual(denyOf(root.id), ["mcp__srv__one"], "the lead stays off");
		// A sibling without a pin inherits the ROOT's default, not cat's usage.
		assert.deepEqual(denyOf(dog.id), ["mcp__srv__one"], "the sibling stays off");
		// The pinned teammate keeps its explicit grant: unrestricted.
		assert.equal(world.restrictions.some((entry) => entry.agentId === cat.id), false, "the pinned teammate is unrestricted");
		// The lead's own usage still defaults it on (no ceiling change): the
		// restriction disappears after the lead itself uses the server.
		world.commit(root.session, {
			type: "tool/call",
			data: { turn: 1, step: 1, callId: "c2", name: "mcp__srv__one", arguments: "{}" },
		});
		const rootEntries = world.restrictions.filter((entry) => entry.agentId === root.id);
		assert.equal(rootEntries.every((entry) => entry.deny.length === 0), true, "the lead's own usage defaults it on");
	} finally {
		await disposePlugin();
	}
});

test("host apply: an unreadable effective set fails closed (deny all live MCP)", async () => {
	world = makeWorld();
	const projections = projectionRegistry();
	const root = makeAgent("s-lead17", makeSession("s-lead17"));
	world.agents.set(root.id, root);
	world.commit = (session, event) => projections.commit(session, event);
	world.context = makeContext(projections);

	const disposePlugin = await host.apply(world.context);
	try {
		// The lead's own USAGE (no pin) defaults it ON: unrestricted.
		world.commit(root.session, {
			type: "tool/call",
			data: { turn: 1, step: 1, callId: "c1", name: "mcp__srv__one", arguments: "{}" },
		});
		assert.equal(world.restrictions.some((entry) => entry.agentId === root.id), false);

		// A scope rebuild (cold resume) disposes the old scope's restriction.
		// If the projection state is unreadable at that moment, the plugin
		// must deny every live MCP tool (fail CLOSED) rather than computing a
		// different set; the next readable sync restores the true one.
		world.emit("agent/disposed", { agent: root });
		world.stateOfThrows = new Set([root.session.id]);
		const resumed = makeAgent(root.id, root.session);
		world.agents.set(resumed.id, resumed);
		world.emit("agent/created", { agent: resumed });
		const entry = world.restrictions.find((item) => item.agentId === root.id);
		assert.ok(entry !== undefined, "the resumed scope is restricted");
		assert.deepEqual(entry.deny, ["mcp__srv__one"]);
		assert.match(world.warnings.join("; "), /denying all MCP tools for now/);

		// Once the state is readable again, the true (usage-derived ON) set returns.
		world.stateOfThrows = new Set();
		world.emit("tools/change");
		assert.equal(world.restrictions.some((item) => item.agentId === root.id), false);

		// The resumed scope computes the EXACT set on the first pass: no
		// transient deny-all and no leak — the prompt cache stays valid.
		world.emit("agent/disposed", { agent: resumed });
		const resumedAgain = makeAgent(root.id, root.session);
		world.agents.set(resumedAgain.id, resumedAgain);
		world.emit("agent/created", { agent: resumedAgain });
		assert.equal(world.restrictions.some((item) => item.agentId === root.id), false, "accurate at the first pass");
	} finally {
		await disposePlugin();
	}
});

