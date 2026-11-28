// Pure-logic tests for the mcpTools projection unit.
import assert from "node:assert/strict";
import test from "node:test";
import {
	applyToggleEvent,
	createMcpToggleProjection,
	isMcpToolName,
	normalizeCommandArgument,
	COMMAND_NAME,
	DISABLED_SOURCE_KIND,
	REFERENCE_SOURCE_KIND,
} from "../projection.js";

const BASE = { sessionId: "session-1", inheritedEventCount: 0, mcpUsed: false };

const call = (name, seq = 0) => ({ type: "tool/call", seq, data: { turn: 1, step: 1, callId: "c1", name, arguments: "{}" } });
const run = (args, seq = 0, commandId = "cmd-a-1") => ({ type: "command/run", seq, data: { commandId, name: COMMAND_NAME, args, source: "user" } });

test("isMcpToolName matches only the mcp__ namespace", () => {
	assert.equal(isMcpToolName("mcp__w10x64__Shell"), true);
	assert.equal(isMcpToolName("mcp__"), true);
	assert.equal(isMcpToolName("bash"), false);
	assert.equal(isMcpToolName("read_mcp_resource"), false);
	assert.equal(isMcpToolName(undefined), false);
	assert.equal(isMcpToolName(42), false);
});

test("normalizeCommandArgument trims, lowercases, and tolerates junk", () => {
	assert.equal(normalizeCommandArgument(" On "), "on");
	assert.equal(normalizeCommandArgument("OFF"), "off");
	assert.equal(normalizeCommandArgument(undefined), "");
	assert.equal(normalizeCommandArgument(7), "");
});

test("a tool/call with an mcp__ name marks the session as used", () => {
	const next = applyToggleEvent(BASE, call("mcp__w10x64__Click"));
	assert.deepEqual(next, { sessionId: "session-1", inheritedEventCount: 0, mcpUsed: true });
	assert.notEqual(next, BASE);
});

test("a non-mcp tool/call keeps the same state reference", () => {
	assert.equal(applyToggleEvent(BASE, call("bash")), BASE);
	assert.equal(applyToggleEvent(BASE, call("read_mcp_resource")), BASE);
});

test("programmatic ptc dispatches with mcp__ names also count", () => {
	const event = { type: "tool/ptc-dispatch", seq: 0, data: { rootCallId: "r", parentCallId: "p", subCallId: "s", name: "mcp__srv__tool", arguments: "null" } };
	assert.deepEqual(applyToggleEvent(BASE, event), { sessionId: "session-1", inheritedEventCount: 0, mcpUsed: true });
});

test("once used, later calls do not allocate a new state", () => {
	const used = { ...BASE, mcpUsed: true };
	assert.equal(applyToggleEvent(used, call("mcp__srv__tool")), used);
});

test("unrelated events keep the same state reference", () => {
	assert.equal(applyToggleEvent(BASE, { type: "user/message", data: {} }), BASE);
	assert.equal(applyToggleEvent(BASE, { type: "turn/start", data: { turn: 1 } }), BASE);
	assert.equal(applyToggleEvent(BASE, { type: "tool/result", data: {} }), BASE);
	assert.equal(applyToggleEvent(BASE, { type: "command/done", seq: 3, data: { commandId: "x" } }), BASE);
	assert.equal(applyToggleEvent(BASE, { type: "agent/inbox/spliced", seq: 4, data: { target: "next-turn", start: 0, inserted: [] } }), BASE);
});

test("a malformed or absent name never throws and stays unused", () => {
	assert.equal(applyToggleEvent(BASE, { type: "tool/call", data: {} }), BASE);
	assert.equal(applyToggleEvent(BASE, { type: "tool/call", data: { name: ["mcp__x"] } }), BASE);
	assert.equal(applyToggleEvent(BASE, { type: "tool/call" }), BASE);
});

test("command/run of this command pins on and off, recording the flip", () => {
	const on = applyToggleEvent(BASE, run(" on ", 1, "cmd-a-1"));
	assert.deepEqual(on, { sessionId: "session-1", inheritedEventCount: 0, mcpUsed: false, selection: true, flip: { to: true, commandId: "cmd-a-1" } });
	const off = applyToggleEvent(on, run("off", 2, "cmd-a-2"));
	assert.deepEqual(off, { sessionId: "session-1", inheritedEventCount: 0, mcpUsed: false, selection: false, flip: { to: false, commandId: "cmd-a-2" } });
	// Repeating the same value allocates nothing and flips nothing.
	assert.equal(applyToggleEvent(off, run("off", 3, "cmd-a-3")), off);
});

test("command/run of other commands records nothing", () => {
	assert.equal(applyToggleEvent(BASE, { type: "command/run", seq: 1, data: { commandId: "x", name: "permission", args: "auto" } }), BASE);
	assert.equal(applyToggleEvent(BASE, { type: "command/run", seq: 1, data: {} }), BASE);
});

test("status and invalid arguments record no selection", () => {
	assert.equal(applyToggleEvent(BASE, run("", 1)), BASE);
	assert.equal(applyToggleEvent(BASE, run("maybe", 1)), BASE);
});

test("toggle flips the effective value and records every flip", () => {
	// No selection, unused → toggle selects ON (an off→on transition).
	const first = applyToggleEvent(BASE, run("toggle", 1, "cmd-t-1"));
	assert.deepEqual(first.selection, true);
	assert.deepEqual(first.flip, { to: true, commandId: "cmd-t-1" });
	// Toggling again pins OFF explicitly (an on→off transition).
	const back = applyToggleEvent(first, run("toggle", 2, "cmd-t-2"));
	assert.deepEqual(back.selection, false);
	assert.deepEqual(back.flip, { to: false, commandId: "cmd-t-2" });
});

test("enabling an already-on session pins the value but records no flip", () => {
	// Usage-derived default ON: an explicit `on` changes nothing effective.
	const used = { ...BASE, mcpUsed: true };
	const pinned = applyToggleEvent(used, run("on", 1, "cmd-n-1"));
	assert.deepEqual(pinned, { sessionId: "session-1", inheritedEventCount: 0, mcpUsed: true, selection: true });
	// Disabling that session IS an on→off transition and flips.
	const off = applyToggleEvent(pinned, run("off", 2, "cmd-n-2"));
	assert.deepEqual(off.flip, { to: false, commandId: "cmd-n-2" });
});

test("disabling an already-off session pins the value but records no flip", () => {
	// Default OFF (unused, unselected): an explicit `off` changes nothing effective.
	const pinned = applyToggleEvent(BASE, run("off", 1, "cmd-f-1"));
	assert.deepEqual(pinned, { sessionId: "session-1", inheritedEventCount: 0, mcpUsed: false, selection: false });
	assert.equal(pinned.flip, undefined);
});

test("a flip without a usable command id is not recorded", () => {
	const event = { type: "command/run", seq: 1, data: { name: COMMAND_NAME, args: "on", source: "user" } };
	const next = applyToggleEvent(BASE, event);
	assert.equal(next.selection, true);
	assert.equal(next.flip, undefined);
});

test("events below the inherited prefix are ignored for selections and flips", () => {
	const fork = { sessionId: "s-fork", inheritedEventCount: 3, mcpUsed: false };
	assert.equal(applyToggleEvent(fork, run("off", 0, "cmd-p-0")), fork);
	assert.equal(applyToggleEvent(fork, run("on", 2, "cmd-p-2")), fork);
	const own = applyToggleEvent(fork, run("on", 3, "cmd-o-3"));
	assert.equal(own.selection, true);
	assert.deepEqual(own.flip, { to: true, commandId: "cmd-o-3" });
});

test("projection init reads the session header id and inherited prefix", () => {
	const projection = createMcpToggleProjection(() => true);
	assert.deepEqual(projection.init({ id: "session-9", version: 4, createdAt: 0 }, 4), { sessionId: "session-9", inheritedEventCount: 4, mcpUsed: false });
	assert.deepEqual(projection.init({ id: "session-9", version: 4, createdAt: 0 }), { sessionId: "session-9", inheritedEventCount: 0, mcpUsed: false });
});

test("view reports the pinned selection, else the tree default, with reference stability", () => {
	let treeUsed = false;
	const seen = [];
	const projection = createMcpToggleProjection((sessionId) => {
		seen.push(sessionId);
		return treeUsed;
	});

	// Default: no selection → tree default.
	const first = projection.wire.view({ ...BASE });
	assert.deepEqual(first, { available: false, used: false });
	assert.equal(projection.wire.view({ ...BASE }), first);

	// A pinned selection wins over the tree default.
	const pinned = projection.wire.view({ ...BASE, selection: true });
	assert.deepEqual(pinned, { available: true, used: false });
	assert.notEqual(pinned, first);

	// The tree default flips when usage appears (view recompute reads it live).
	treeUsed = true;
	const flipped = projection.wire.view({ ...BASE });
	assert.deepEqual(flipped, { available: true, used: false });
	assert.notEqual(flipped, first);

	// Another session gets its own cached reference.
	const other = projection.wire.view({ sessionId: "session-2", inheritedEventCount: 0, mcpUsed: true });
	assert.deepEqual(other, { available: true, used: true });
	assert.notEqual(other, flipped);
	assert.deepEqual(seen, ["session-1", "session-1", "session-1", "session-2"], "a pinned selection skips the tree default read");
});

test("wire view passes the declared view schema", () => {
	const projection = createMcpToggleProjection(() => false);
	const view = projection.wire.view({ ...BASE });
	assert.deepEqual(projection.wire.viewSchema.parse(view), { available: false, used: false });
	assert.throws(() => projection.wire.viewSchema.parse({ available: "yes", used: false }));
});

test("state schema validates persisted state strictly", () => {
	const projection = createMcpToggleProjection(() => true);
	assert.deepEqual(
		projection.stateSchema.parse({ sessionId: "s", inheritedEventCount: 0, mcpUsed: false }),
		{ sessionId: "s", inheritedEventCount: 0, mcpUsed: false },
	);
	assert.deepEqual(
		projection.stateSchema.parse({ sessionId: "s", inheritedEventCount: 2, mcpUsed: true, selection: false }),
		{ sessionId: "s", inheritedEventCount: 2, mcpUsed: true, selection: false },
	);
	assert.deepEqual(
		projection.stateSchema.parse({ sessionId: "s", inheritedEventCount: 0, mcpUsed: false, selection: true, flip: { to: true, commandId: "cmd-x-1" } }),
		{ sessionId: "s", inheritedEventCount: 0, mcpUsed: false, selection: true, flip: { to: true, commandId: "cmd-x-1" } },
	);
	assert.throws(() => projection.stateSchema.parse({ sessionId: "s", inheritedEventCount: 0, mcpUsed: false, extra: 1 }));
	assert.throws(() => projection.stateSchema.parse({ sessionId: "", inheritedEventCount: 0, mcpUsed: false }));
	assert.throws(() => projection.stateSchema.parse({ sessionId: "s", inheritedEventCount: -1, mcpUsed: false }));
	assert.throws(() => projection.stateSchema.parse({ sessionId: "s", inheritedEventCount: 0, mcpUsed: false, flip: { to: true } }));
	assert.throws(() => projection.stateSchema.parse({ sessionId: "s", inheritedEventCount: 0, mcpUsed: false, flip: { to: true, commandId: "" } }));
	assert.throws(() => projection.stateSchema.parse({ sessionId: "s", inheritedEventCount: 0 }));
});
