// Module-load smoke tests: the host entry must import against the DSH
// installation packages, and the browser module must register through the
// module loader with the documented plugin surface.
import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import path from "node:path";

test("host entry exports the documented plugin surface", async () => {
	const host = await import("../index.js");
	assert.equal(typeof host.apply, "function");
	assert.deepEqual([...host.inject].sort(), ["agents", "sessionProjections", "subagents", "tools"]);
	assert.equal(host.COMMAND_NAME, "mcp-tools");
	assert.equal(host.REFERENCE_SOURCE_KIND, "mcp-toggle/reference");
	assert.equal(host.DISABLED_SOURCE_KIND, "mcp-toggle/disabled");
	assert.equal(host.CHANGE_SOURCE_KIND, "mcp-toggle/change");
	// The schemastery Config for the reference-injection settings.
	assert.equal(typeof host.Config, "function");
	const resolved = host.Config({ referencePath: "guide.md", groups: [{ id: "w-latest", servers: ["w10x64"] }] });
	assert.equal(resolved.groups[0].leadGrantable, true);
	assert.equal(resolved.groups[0].referencePath, "");
	assert.equal(resolved.referencePath, "guide.md");
	assert.equal(resolved.maxReferenceBytes, 262144);
	assert.equal(host.Config({}).referencePath, "");
	// apply is async and resolves to a disposer, per the cordis effect contract.
	assert.equal(host.apply?.constructor?.name, "AsyncFunction");
});

test("browser module registers with the loader under its package id", async () => {
	let captured;
	globalThis.window = { __ModuleLoader__: { load(definition) { captured = definition } } };
	try {
		await import("../client.js");
		assert.equal(captured.id, "dsh-mcp-toggle");
		assert.equal(typeof captured.factory, "function");
		const reactStub = {
			createElement: () => null,
			useState: () => [false, () => {}],
			useRef: () => ({ current: null }),
			useEffect: () => {},
			useId: () => "tip",
			cloneElement: () => null,
			Fragment: Symbol.for("react.fragment"),
		};
		const reactDomStub = { createPortal: () => null };
		const plugin = captured.factory((specifier) => {
			assert.ok(specifier === "react" || specifier === "react-dom", `unexpected module "${specifier}"`);
			return specifier === "react" ? reactStub : reactDomStub;
		});
		assert.equal(typeof plugin.apply, "function");
		assert.deepEqual([...plugin.inject].sort(), ["commandUi", "locale", "remote", "remote.commands", "sessions", "slots"]);
	} finally {
		delete globalThis.window;
	}
});

test("the patch file names this package exactly once", async () => {
	const { readFile } = await import("node:fs/promises");
	const patch = await readFile(path.join(path.dirname(new URL(import.meta.url).pathname), "..", "cordis.patch.yml"), "utf8");
	assert.match(patch, /name: 'dsh-mcp-toggle'/);
	assert.equal(patch.match(/- id:/g)?.length, 1);
});
