/**
 * Prints the changelog section of the current version, for the GitHub release.
 * `node scripts/release-notes.ts` for pi-offload, `node scripts/release-notes.ts roam` for the Pi Roam plugin.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

const dir = process.argv[2] ?? ".";
const root = path.join(import.meta.dirname, "..", dir);
const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version: string };
const sections = readFileSync(path.join(root, "CHANGELOG.md"), "utf8").split(/^(?=## \[|\[[^\]]+\]: )/m);
const notes = sections
	.find((s) => s.startsWith(`## [${version}]`))
	?.replace(/^.*\n/, "")
	.trim();
if (!notes) {
	console.error(`${path.join(dir, "CHANGELOG.md")} has no entries for ${version}`);
	process.exit(1);
}
// Relative links work in the repository, not on the release page.
const tag = `${dir === "." ? "" : `${dir}-`}v${version}`;
const base = `https://github.com/JohnnyTheTank/pi-offload/blob/${tag}/${dir === "." ? "" : `${dir}/`}`;
console.log(notes.replace(/\]\((?!https?:|#)([^)\s]+)\)/g, (_, link: string) => `](${new URL(link, base)})`));
