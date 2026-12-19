import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, findProjectConfig, loadConfig, validateConfig } from "../src/core/config.ts";

describe("config", () => {
	let root: string;
	let agentDir: string;
	let project: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-offload-config-"));
		agentDir = path.join(root, "agent");
		project = path.join(root, "project");
		fs.mkdirSync(agentDir);
		fs.mkdirSync(path.join(project, ".pi"), { recursive: true });
		fs.mkdirSync(path.join(project, "src", "deep"), { recursive: true });
	});
	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	const write = (file: string, value: unknown) =>
		fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));

	it("uses defaults without files", () => {
		const loaded = loadConfig({ agentDir, cwd: project, projectTrusted: true });
		expect(loaded.config).toEqual(DEFAULT_CONFIG);
		expect(new Set(Object.values(loaded.sources))).toEqual(new Set(["default"]));
		expect(loaded.diagnostics).toEqual([]);
	});

	it("layers global and trusted project files and records sources", () => {
		write(path.join(agentDir, "offload.json"), { maxConcurrent: 2, maxTurns: 50, subagentModel: "a/b" });
		write(path.join(project, ".pi", "offload.json"), { maxTurns: 10 });
		const loaded = loadConfig({ agentDir, cwd: path.join(project, "src", "deep"), projectTrusted: true });
		expect(loaded.config).toMatchObject({ maxConcurrent: 2, maxTurns: 10, subagentModel: "a/b" });
		expect(loaded.sources).toMatchObject({ maxConcurrent: "global", maxTurns: "project", widget: "default" });
		expect(loaded.files.project).toBe(path.join(project, ".pi", "offload.json"));
	});

	it("ignores the project file when the project is not trusted", () => {
		write(path.join(project, ".pi", "offload.json"), { maxTurns: 10 });
		const loaded = loadConfig({ agentDir, cwd: project, projectTrusted: false });
		expect(loaded.config.maxTurns).toBe(DEFAULT_CONFIG.maxTurns);
		expect(loaded.files.project).toBeUndefined();
	});

	it("reports invalid JSON, unknown and invalid keys, and keeps the valid ones", () => {
		write(path.join(agentDir, "offload.json"), {
			maxConcurrent: 0,
			maxTurns: 7,
			colour: "red",
			extensions: "some",
			scratchpad: "loud",
		});
		write(path.join(project, ".pi", "offload.json"), "{ nope");
		const loaded = loadConfig({ agentDir, cwd: project, projectTrusted: true });
		expect(loaded.config.maxTurns).toBe(7);
		expect(loaded.config.maxConcurrent).toBe(DEFAULT_CONFIG.maxConcurrent);
		expect(loaded.config.extensions).toBe("inherit");
		expect(loaded.config.scratchpad).toBe("push");
		const messages = loaded.diagnostics.map((d) => `${d.level}: ${d.message}`).join("\n");
		expect(messages).toMatch(/warning: unknown key "colour"/);
		expect(messages).toMatch(/error: "maxConcurrent"/);
		expect(messages).toMatch(/error: "extensions"/);
		expect(messages).toMatch(/error: "scratchpad"/);
		expect(messages).toMatch(/invalid JSON/);
	});

	it("takes a model per tier and drops a models object with unknown tiers", () => {
		const good = validateConfig({ models: { fast: "google/gemini-flash-latest:low", strong: "a/b:high" } }, "x");
		expect(good.diagnostics).toEqual([]);
		expect(good.config.models).toEqual({ fast: "google/gemini-flash-latest:low", strong: "a/b:high" });
		const bad = validateConfig({ models: { turbo: "a/b" }, maxTurns: 5 }, "x");
		expect(bad.diagnostics.map((d) => d.message).join()).toContain('"models"');
		expect(bad.config).toEqual({ maxTurns: 5 });
	});

	it("rejects non-objects", () => {
		expect(validateConfig([1], "x").diagnostics[0]?.message).toMatch(/JSON object/);
	});

	it("finds the nearest project config upwards", () => {
		write(path.join(project, ".pi", "offload.json"), {});
		expect(findProjectConfig(path.join(project, "src", "deep"))).toBe(path.join(project, ".pi", "offload.json"));
	});
});

describe("JSON schema", () => {
	it("schema/offload.schema.json matches the config schema (run npm run schema)", async () => {
		const { ConfigSchema } = await import("../src/core/config.ts");
		const file = JSON.parse(
			fs.readFileSync(path.join(import.meta.dirname, "..", "schema", "offload.schema.json"), "utf8"),
		);
		expect(file.properties).toEqual(JSON.parse(JSON.stringify(ConfigSchema.properties)));
	});
});
