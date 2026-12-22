/** Which part of the source may import what. The core has to work under every engine. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const src = path.resolve(import.meta.dirname, "../src");

/** The imports of every file in a directory, as "file: specifier"; type-only imports are marked. */
function importsOf(dir: string): { file: string; from: string; typeOnly: boolean }[] {
	return readdirSync(path.join(src, dir), { recursive: true, encoding: "utf8" })
		.filter((name) => name.endsWith(".ts"))
		.flatMap((name) => {
			const text = readFileSync(path.join(src, dir, name), "utf8");
			return [...text.matchAll(/^(import|export)( type)?\b[^;]*?from "([^"]+)";/gms)].map((m) => ({
				file: `${dir}/${name}`,
				from: m[3]!,
				typeOnly: !!m[2],
			}));
		});
}

describe("module boundaries", () => {
	it("the core imports no pi package and nothing outside itself", () => {
		const imports = importsOf("core");
		expect(imports.length).toBeGreaterThan(20);
		const wrong = imports.filter((i) => i.from.startsWith("@earendil-works/") || i.from.startsWith("../"));
		expect(wrong).toEqual([]);
	});

	it("the durable engine gets pi-durable from its host: it imports types only, and no other engine", () => {
		const imports = importsOf("durable");
		expect(imports.length).toBeGreaterThan(20);
		const wrong = imports.filter(
			(i) =>
				/^\.\.\/(sdk|extension|tui|offload)/.test(i.from) ||
				(i.from.startsWith("@earendil-works/") && !(i.typeOnly && /\/pi-durable(\/env)?$/.test(i.from))),
		);
		expect(wrong).toEqual([]);
	});

	it("the SDK engine does not depend on the extension or its UI", () => {
		const wrong = importsOf("sdk").filter((i) => /extension\/|tui\/|offload\.ts/.test(i.from));
		expect(wrong).toEqual([]);
	});
});
