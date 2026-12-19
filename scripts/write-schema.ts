/** Writes schema/offload.schema.json from the config schema, for editor validation of offload.json. */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigSchema } from "../src/core/config.ts";

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "schema", "offload.schema.json");
const schema = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	$id: "https://raw.githubusercontent.com/JohnnyTheTank/pi-offload/main/schema/offload.schema.json",
	title: "pi-offload settings (offload.json)",
	...JSON.parse(JSON.stringify(ConfigSchema)),
	// Editors flag typos; pi-offload itself ignores unknown keys with a warning.
	additionalProperties: false,
};
writeFileSync(out, `${JSON.stringify(schema, null, "\t")}\n`);
console.log(`wrote ${path.relative(process.cwd(), out)}`);
