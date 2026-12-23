/**
 * Bundles the durable engine into the Pi Roam plugin (`roam/src/engine/`). A plugin's facets may import
 * files of their own folder only, and Pi Roam installs no dependencies for it.
 */
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const out = path.join(root, "roam/src/engine");
mkdirSync(out, { recursive: true });
const { metafile } = await build({
	entryPoints: [path.join(root, "src/durable/index.ts")],
	outfile: path.join(out, "index.js"),
	bundle: true,
	metafile: true,
	platform: "node",
	format: "esm",
	target: "node22",
	legalComments: "inline",
	// yaml's build for Node is CommonJS, which needs a `require` a facet does not have.
	alias: { yaml: path.join(root, "node_modules/yaml/browser/index.js") },
	banner: { js: "// Built from pi-offload's src/durable by scripts/build-roam.ts. Do not edit." },
	logLevel: "warning",
});
// The licenses of the bundled packages ask for their text in every copy.
const bundled = new Set(
	Object.keys(metafile.inputs).flatMap((file) => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(file)?.[0] ?? []),
);
const licenses = [...bundled].sort().map((folder) => {
	const file = readdirSync(folder).find((name) => /^licen[cs]e(\.\w+)?$/i.test(name));
	if (!file) throw new Error(`${folder} has no license file`);
	const { name, version } = JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8"));
	return `${name} ${version}\n\n${readFileSync(path.join(folder, file), "utf8").trim()}\n`;
});
writeFileSync(
	path.join(out, "THIRD-PARTY-LICENSES.txt"),
	`index.js contains code of these packages.\n\n${licenses.join(`\n${"-".repeat(80)}\n\n`)}`,
);
// For the plugin's own type check, in this repository only.
writeFileSync(path.join(out, "index.d.ts"), 'export * from "../../../dist/durable/index.js";\n');
copyFileSync(path.join(root, "LICENSE"), path.join(root, "roam/LICENSE"));
