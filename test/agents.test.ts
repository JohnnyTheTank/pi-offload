import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUILTIN_AGENTS, discoverAgents, findAgent, formatAgentList, parseAgentFile } from "../src/core/agents.ts";

describe("agent definitions", () => {
	it("parses frontmatter in the format other pi subagent extensions use", () => {
		const { agent, diagnostic } = parseAgentFile(
			[
				"---",
				"name: docs-writer",
				"description: Writes docs",
				"model: anthropic/claude-sonnet-5-5:medium",
				"thinking: low",
				"tools: read, write, edit",
				"max_turns: 12",
				"isolation: worktree",
				"---",
				"You write documentation.",
			].join("\n"),
			"/x/docs-writer.md",
			"user",
		);
		expect(diagnostic).toBeUndefined();
		expect(agent).toMatchObject({
			name: "docs-writer",
			description: "Writes docs",
			model: "anthropic/claude-sonnet-5-5:medium",
			thinking: "low",
			tools: ["read", "write", "edit"],
			maxTurns: 12,
			isolation: "worktree",
			promptMode: "append",
			systemPrompt: "You write documentation.",
			source: "user",
		});
	});

	it("defaults the name to the file name, accepts tool lists and model inherit", () => {
		const { agent } = parseAgentFile("---\ntools: [read, grep]\nmodel: inherit\n---\nBody", "/x/helper.md", "project");
		expect(agent).toMatchObject({ name: "helper", tools: ["read", "grep"], model: undefined });
	});

	it("reads a model tier and rejects unknown ones", () => {
		expect(parseAgentFile("---\ntier: fast\n---\nBody", "/x/watch.md", "user").agent).toMatchObject({ tier: "fast" });
		expect(parseAgentFile("---\ntier: huge\n---\nBody", "/x/bad.md", "user").diagnostic?.message).toContain(
			"tier must be one of fast, standard, strong",
		);
	});

	it("reports invalid fields instead of throwing", () => {
		const { agent, diagnostic } = parseAgentFile(
			"---\nmodel: sonnet\nthinking: huge\nmax_turns: -1\nisolation: docker\nprompt_mode: merge\n---\n",
			"/x/bad.md",
			"user",
		);
		expect(agent).toBeUndefined();
		for (const word of ["model", "thinking", "max_turns", "isolation", "prompt_mode"]) {
			expect(diagnostic?.message).toContain(word);
		}
		expect(parseAgentFile("---\nname: 'bad name!'\n---\n", "/x/y.md", "user").diagnostic?.message).toMatch(
			/invalid name/,
		);
	});

	describe("discovery", () => {
		let root: string;
		beforeEach(() => {
			root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-offload-agents-"));
			fs.mkdirSync(path.join(root, "agent", "agents"), { recursive: true });
			fs.mkdirSync(path.join(root, "proj", ".pi", "agents"), { recursive: true });
			fs.writeFileSync(path.join(root, "agent", "agents", "scout.md"), "---\ndescription: my scout\n---\nUser scout");
			fs.writeFileSync(path.join(root, "agent", "agents", "only-user.md"), "---\n---\nx");
			fs.writeFileSync(path.join(root, "proj", ".pi", "agents", "scout.md"), "---\ndescription: project scout\n---\nP");
			fs.writeFileSync(path.join(root, "proj", ".pi", "agents", "broken.md"), "---\nthinking: nope\n---\n");
		});
		afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

		it("lets project agents override user agents, which override built-ins", () => {
			const catalog = discoverAgents({
				agentDir: path.join(root, "agent"),
				cwd: path.join(root, "proj"),
				projectTrusted: true,
			});
			expect(findAgent(catalog, "Scout")?.description).toBe("project scout");
			expect(findAgent(catalog, "only-user")?.source).toBe("user");
			expect(findAgent(catalog, "general")?.source).toBe("builtin");
			expect(catalog.diagnostics.map((d) => path.basename(d.file))).toEqual(["broken.md"]);
		});

		it("skips project agents in untrusted projects", () => {
			const catalog = discoverAgents({
				agentDir: path.join(root, "agent"),
				cwd: path.join(root, "proj"),
				projectTrusted: false,
			});
			expect(findAgent(catalog, "scout")?.description).toBe("my scout");
			expect(catalog.dirs.project).toBeUndefined();
		});
	});

	it("ships general, scout and reviewer, and formats a list", () => {
		expect(BUILTIN_AGENTS.map((a) => a.name)).toEqual(["general", "scout", "reviewer"]);
		const scout = BUILTIN_AGENTS.find((a) => a.name === "scout")!;
		expect(scout.tools).not.toContain("edit");
		expect(formatAgentList(BUILTIN_AGENTS)).toMatch(/^- general: /);
	});
});
