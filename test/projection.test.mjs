// Pure-logic tests for the mcpTools projection unit (v3 token-set model).
import assert from "node:assert/strict";
import test from "node:test";
import {
	COMMAND_NAME,
	CHANGE_SOURCE_KIND,
	createMcpToggleProjection,
	createToggleFold,
	isMcpToolName,
	parseCommandInput,
	serverOfToolName,
} from "../projection.js";

const BASE = { sessionId: "session-1", inheritedEventCount: 0, usedServers: [] };

// A fake known-token set: group "w-latest" plus servers "srv" and "other",
// with their explicit g:/s: forms.
const KNOWN = new Set(["all", "w-latest", "srv", "other", "g:w-latest", "s:srv", "s:other"]);
const fold = createToggleFold(() => KNOWN);

const call = (name, seq = 0) => ({ type: "tool/call", seq, data: { turn: 1, step: 1, callId: "c1", name, arguments: "{}" } });
const run = (args, seq = 0, commandId = "cmd-a-1") => ({ type: "command/run", seq, data: { commandId, name: COMMAND_NAME, args, source: "user" } });

test("isMcpToolName and serverOfToolName split the mcp__ namespace", () => {
	assert.equal(isMcpToolName("mcp__w10x64__Shell"), true);
	assert.equal(isMcpToolName("mcp__"), true);
	assert.equal(isMcpToolName("bash"), false);
	assert.equal(isMcpToolName(undefined), false);
	assert.equal(serverOfToolName("mcp__w10x64__Shell"), "w10x64");
	assert.equal(serverOfToolName("mcp__w10x64"), "w10x64");
	assert.equal(serverOfToolName("bash"), undefined);
	assert.equal(serverOfToolName("mcp__"), "");
});

test("parseCommandInput: legacy keywords case-insensitive, tokens keep case", () => {
	assert.deepEqual(parseCommandInput(""), { kind: "status" });
	assert.deepEqual(parseCommandInput("   "), { kind: "status" });
	assert.deepEqual(parseCommandInput(" On "), { kind: "set", tokens: ["all"] });
	assert.deepEqual(parseCommandInput("OFF"), { kind: "set", tokens: [] });
	assert.deepEqual(parseCommandInput("Toggle"), { kind: "toggle" });
	// Token lists: trimmed, deduped, sorted; case preserved; empty tokens drop.
	assert.deepEqual(parseCommandInput("W-Latest, srv ,srv,, other"), { kind: "set", tokens: ["W-Latest", "other", "srv"] });
	// Explicit g:/s: prefixes name groups and servers; other prefixes or
	// stray characters are invalid arguments.
	assert.deepEqual(parseCommandInput("g:w-latest,s:srv"), { kind: "set", tokens: ["g:w-latest", "s:srv"] });
	assert.deepEqual(parseCommandInput("s:srv, srv"), { kind: "set", tokens: ["s:srv", "srv"] });
	assert.deepEqual(parseCommandInput("x:w-latest"), { kind: "invalid", argument: "x:w-latest" });
	assert.deepEqual(parseCommandInput("g:"), { kind: "invalid", argument: "g:" });
	assert.deepEqual(parseCommandInput(",,,"), { kind: "invalid", argument: ",,," });
	assert.deepEqual(parseCommandInput(undefined), { kind: "status" });
});

test("a tool/call with an mcp__ name records the server", () => {
	const next = fold(BASE, call("mcp__w10x64__Click"));
	assert.deepEqual(next, { sessionId: "session-1", inheritedEventCount: 0, usedServers: ["w10x64"] });
	assert.notEqual(next, BASE);
});

test("a non-mcp tool/call keeps the same state reference", () => {
	assert.equal(fold(BASE, call("bash")), BASE);
	assert.equal(fold(BASE, call("read_mcp_resource")), BASE);
});

test("programmatic ptc dispatches with mcp__ names also count", () => {
	const event = { type: "tool/ptc-dispatch", seq: 0, data: { rootCallId: "r", parentCallId: "p", subCallId: "s", name: "mcp__srv__tool", arguments: "null" } };
	assert.deepEqual(fold(BASE, event), { sessionId: "session-1", inheritedEventCount: 0, usedServers: ["srv"] });
});

test("usage accumulates distinct servers, sorted; repeats allocate nothing", () => {
	let state = fold(BASE, call("mcp__other__two"));
	state = fold(state, call("mcp__srv__one"));
	assert.deepEqual(state.usedServers, ["other", "srv"]);
	assert.equal(fold(state, call("mcp__srv__one")), state);
});

test("unrelated events keep the same state reference", () => {
	assert.equal(fold(BASE, { type: "user/message", data: {} }), BASE);
	assert.equal(fold(BASE, { type: "turn/start", data: { turn: 1 } }), BASE);
	assert.equal(fold(BASE, { type: "tool/result", data: {} }), BASE);
	assert.equal(fold(BASE, { type: "command/done", seq: 3, data: { commandId: "x" } }), BASE);
});

test("legacy arguments map onto the token model: on/off/toggle", () => {
	const on = fold(BASE, run("on"));
	assert.deepEqual(on.selection, ["all"]);
	assert.deepEqual(on.flip, { from: null, to: ["all"], commandId: "cmd-a-1" });
	const off = fold(on, run("off", 1, "cmd-a-2"));
	assert.deepEqual(off.selection, []);
	assert.deepEqual(off.flip, { from: ["all"], to: [], commandId: "cmd-a-2" });
	// Toggle flips between [] and ['all'] based on the previous pin or usage.
	const toggled = fold(off, run("toggle", 2, "cmd-a-3"));
	assert.deepEqual(toggled.selection, ["all"]);
	const usedBase = { ...BASE, usedServers: ["srv"] };
	const toggledFromUsage = fold(usedBase, run("toggle", 1, "cmd-b-1"));
	assert.deepEqual(toggledFromUsage.selection, []);
});

test("status and invalid invocations record no pin", () => {
	assert.equal(fold(BASE, run("")), BASE);
	assert.equal(fold(BASE, run(",,,", 1)), BASE);
	assert.equal(fold(BASE, { type: "command/run", seq: 1, data: { commandId: "x", name: "other-command", args: "on" } }), BASE);
});

test("explicit g:/s: tokens pin like bare ones", () => {
	const pinned = fold(BASE, run("g:w-latest,s:srv", 0, "cmd-g-1"));
	assert.deepEqual(pinned.selection, ["g:w-latest", "s:srv"]);
	// Unknown prefixed forms drop like unknown bare tokens.
	const cased = fold(BASE, run("g:ghost", 0, "cmd-g-2"));
	assert.equal(cased, BASE);
});

test("token lists pin as sorted deduped selections; unknown tokens drop", () => {
	const pinned = fold(BASE, run("w-latest, srv ,srv,, other", 0, "cmd-c-1"));
	assert.deepEqual(pinned.selection, ["other", "srv", "w-latest"]);
	assert.deepEqual(pinned.flip, { from: null, to: ["other", "srv", "w-latest"], commandId: "cmd-c-1" });
	// Partially unknown: only the known tokens pin. Matching is
	// case-sensitive — a differently-cased group id is simply unknown.
	const partial = fold(BASE, run("srv, ghost", 0, "cmd-c-2"));
	assert.deepEqual(partial.selection, ["srv"]);
	const cased = fold(BASE, run("W-Latest, srv", 0, "cmd-c-4"));
	assert.deepEqual(cased.selection, ["srv"]);
	// All unknown: the event is ignored entirely (a typo never unpins).
	const untouched = fold(BASE, run("ghost, phantom", 0, "cmd-c-3"));
	assert.equal(untouched, BASE);
});

test("repeating the same pinned tokens is a no-op", () => {
	const pinned = fold(BASE, run("srv, other", 0, "cmd-d-1"));
	assert.equal(fold(pinned, run("other, srv", 1, "cmd-d-2")), pinned);
	assert.equal(pinned.flip.commandId, "cmd-d-1", "the older flip stays");
});

test("a forked-in prefix is ignored", () => {
	const state = { ...BASE, inheritedEventCount: 2 };
	assert.equal(fold(state, run("on", 1)), state);
	const after = fold(state, run("on", 2, "cmd-e-1"));
	assert.deepEqual(after.selection, ["all"]);
});

test("a flip without a usable commandId keeps the previous flip", () => {
	const pinned = fold(BASE, run("srv", 0, "cmd-f-1"));
	const noId = fold(pinned, { type: "command/run", seq: 1, data: { name: COMMAND_NAME, args: "other" } });
	assert.deepEqual(noId.selection, ["other"]);
	assert.deepEqual(noId.flip, { from: null, to: ["srv"], commandId: "cmd-f-1" });
});

test("view reports per-server availability, raw tokens, and groups", () => {
	const host = {
		knownTokens: () => new Set(["all", "w-latest", "srv", "other"]),
		resolveTokens: (tokens) => new Set(tokens.flatMap((token) => (token === "all" ? ["srv", "other"] : token === "w-latest" ? ["srv"] : [token]))),
		liveServerNames: () => new Set(["srv", "other"]),
		groups: () => [{ id: "w-latest", servers: ["srv"] }],
	};
	const definition = createMcpToggleProjection(host);
	const state = definition.init({ id: "session-1" });
	// A tree root defaults to its OWN recorded usage (srv was used).
	assert.deepEqual(definition.wire.view(state), {
		servers: { other: false, srv: false },
		used: [],
		groups: [{ id: "w-latest", servers: ["srv"] }],
	});
	const usedState = definition.apply(state, {
		type: "tool/call",
		seq: 0,
		data: { turn: 1, step: 1, callId: "c0", name: "mcp__srv__one", arguments: "{}" },
	});
	assert.deepEqual(definition.wire.view(usedState), {
		servers: { other: false, srv: true },
		used: ["srv"],
		groups: [{ id: "w-latest", servers: ["srv"] }],
	});
	// A delegation child never inherits that default: own pin or nothing.
	const childDefinition = createMcpToggleProjection(host);
	const childState = childDefinition.apply(
		childDefinition.init({ id: "session-2", origin: "subagent" }),
		{ type: "tool/call", seq: 0, data: { turn: 1, step: 1, callId: "c1", name: "mcp__srv__one", arguments: "{}" } },
	);
	assert.deepEqual(childDefinition.wire.view(childState), {
		servers: { other: false, srv: false },
		used: ["srv"],
		groups: [{ id: "w-latest", servers: ["srv"] }],
	});
	const pinned = definition.apply(usedState, run("w-latest, ghost", 0, "cmd-v-1"));
	assert.deepEqual(definition.wire.view(pinned), {
		servers: { other: false, srv: true },
		used: ["srv"],
		tokens: ["w-latest"],
		groups: [{ id: "w-latest", servers: ["srv"] }],
	});
	// Reference stability: the same inputs return the same view object.
	assert.equal(definition.wire.view(pinned), definition.wire.view(pinned));
});

test("state and view schemas validate persisted state strictly", async () => {
	const { z } = await import("zod");
	const host = {
		knownTokens: () => new Set(["all"]),
		resolveTokens: () => new Set(),
		liveServerNames: () => new Set(),
		groups: () => [],
	};
	const definition = createMcpToggleProjection(host);
	const state = definition.apply(definition.init({ id: "s" }), run("on", 0, "cmd-s-1"));
	definition.stateSchema.parse(state);
	definition.wire.viewSchema.parse(definition.wire.view(state));
	assert.equal(definition.stateVersion, 4);
	assert.equal(CHANGE_SOURCE_KIND, "mcp-toggle/change");
	assert.throws(() => definition.stateSchema.parse({ ...state, selection: true }));
	assert.throws(() => definition.stateSchema.parse({ ...state, extra: 1 }));
});

test("view carries manager-fleet runtime states for dead marking", async () => {
	let states = new Map([["srv", "reconnecting"], ["gone", "closed"]]);
	const host = {
		knownTokens: () => new Set(["all", "srv", "gone", "ok"]),
		resolveTokens: (tokens) => new Set(tokens.filter((token) => token !== "all")),
		liveServerNames: () => new Set(["srv", "gone", "ok"]),
		serverStates: () => states,
		groups: () => [],
	};
	const definition = createMcpToggleProjection(host);
	const state = definition.init({ id: "s-states" });
	assert.deepEqual(definition.wire.view(state), {
		servers: { gone: false, ok: false, srv: false },
		used: [],
		states: { srv: "reconnecting", gone: "closed" },
	});
	// A state change invalidates the single-slot cache; names without a
	// fleet state stay unmarked.
	states = new Map([["srv", "connected"], ["ok", "waiting-credentials"]]);
	const next = definition.wire.view(definition.apply(state, run("on", 0, "cmd-st-1")));
	assert.deepEqual(next.states, { ok: "waiting-credentials", srv: "connected" });
	definition.wire.viewSchema.parse(next);
});
