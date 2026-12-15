// Test-only module-resolution shim. The plugin's runtime dependencies
// (@deepseek-ai/schemastery and zod) are declared in package.json and installed
// into this project's node_modules by `pnpm install`; this hook lets `npm test`
// also run from a bare checkout without that install by mapping the specifiers
// into the DSH installation. The harness itself never loads this file.
//
// The installation's node_modules directory comes from the DSH_MODULES
// environment variable when set (a checkout or a different install prefix);
// the default matches the standard global install location.
import { registerHooks } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Where the DSH installation keeps the @deepseek-ai packages this plugin imports. */
const DSH_MODULES = process.env.DSH_MODULES
	?? "/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules";

/**
 * Read a package's entry file from its manifest. The `import` condition wins over `default`
 * (schemastery ships both a CJS `main` and an ESM entry), and `main` covers manifest-less
 * shapes; the values seen across the installation are plain strings.
 * @param pkgDir - the package directory inside the DSH installation.
 * @returns the entry path relative to the package directory.
 */
function packageEntry(pkgDir) {
	const manifest = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
	const dot = manifest.exports?.["."];
	const conditional = typeof dot === "string" ? dot : typeof dot === "object" && dot !== null ? typeof dot.import === "string" ? dot.import : typeof dot.default === "string" ? dot.default : void 0 : void 0;
	return conditional ?? (typeof manifest.main === "string" ? manifest.main : "index.js");
}

/** Pick the file a subpath export maps to, honoring the manifest exports map. */
function exportsSubpath(pkgDir, subpath) {
	try {
		const manifest = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
		const entry = manifest.exports?.[`./${subpath}`];
		if (typeof entry === "string") return entry;
		if (typeof entry === "object" && entry !== null) {
			if (typeof entry.import === "string") return entry.import;
			if (typeof entry.default === "string") return entry.default;
		}
	} catch {
		// fall through to file probing
	}
	return void 0;
}

/**
 * Resolve one `@deepseek-ai/pkg/subpath` reference to a file inside the package directory.
 * @param pkgDir - the package directory inside the DSH installation.
 * @param subpath - the requested path below the package root.
 * @returns the existing file, or undefined when no candidate exists.
 */
function packageFile(pkgDir, subpath) {
	const mapped = exportsSubpath(pkgDir, subpath);
	for (const candidate of [mapped, subpath, `${subpath}.js`, `${subpath}.mjs`, `${subpath}/index.js`].filter((entry) => typeof entry === "string")) {
		const file = path.join(pkgDir, candidate);
		if (existsSync(file) && statSync(file).isFile()) return file;
	}
	return void 0;
}

registerHooks({
	resolve(specifier, context, nextResolve) {
		// zod and @deepseek-ai/schemastery are declared dependencies resolved
		// from this project's node_modules when installed (the real user
		// layout). Only a bare checkout without `pnpm install` falls back to
		// the DSH installation copy, so installed tests exercise the exact
		// dependency versions the manifest declares.
		if (specifier !== "zod" && !specifier.startsWith("@deepseek-ai/")) return nextResolve(specifier, context);
		try {
			return nextResolve(specifier, context);
		} catch {
			// No local copy: fall through to the installation mapping below.
		}
		if (specifier === "zod") {
			const zodDir = path.join(DSH_MODULES, "zod");
			if (!existsSync(zodDir)) return nextResolve(specifier, context);
			return nextResolve(pathToFileURL(path.join(zodDir, packageEntry(zodDir))).href, context);
		}
		const [, pkg, ...rest] = specifier.split("/");
		if (pkg === void 0 || pkg.length === 0) return nextResolve(specifier, context);
		const pkgDir = path.join(DSH_MODULES, "@deepseek-ai", pkg);
		// A package the installation does not carry falls through to normal resolution, so the
		// shim never masks a genuinely missing dependency with a confusing remap error.
		if (!existsSync(pkgDir)) return nextResolve(specifier, context);
		const file = rest.length === 0 ? path.join(pkgDir, packageEntry(pkgDir)) : packageFile(pkgDir, rest.join("/"));
		if (file === void 0) return nextResolve(specifier, context);
		return nextResolve(pathToFileURL(file).href, context);
	}
});
