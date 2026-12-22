import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUILTIN_AGENTS, findAgent, formatAgentList, packageAgentFiles, parseAgentFile } from "../src/core/agents.ts";
import { discoverAgents } from "../src/sdk/agents.ts";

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

	it("reads a tool denylist", () => {
		const { agent } = parseAgentFile("---\ndisallowed_tools: bash, edit\n---\nBody", "/x/safe.md", "user");
		expect(agent?.disallowedTools).toEqual(["bash", "edit"]);
		expect(formatAgentList([agent!])).toContain("without: bash, edit");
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
				homeDir: path.join(root, "home"),
				packages: [],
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
				homeDir: path.join(root, "home"),
				packages: [],
			});
			expect(findAgent(catalog, "scout")?.description).toBe("my scout");
			expect(catalog.dirs.project).toBeUndefined();
		});

		it("reads .agents/agents from home and from the git root down to the working directory", () => {
			const write = (dir: string, name: string, description: string) => {
				fs.mkdirSync(dir, { recursive: true });
				fs.writeFileSync(path.join(dir, `${name}.md`), `---\ndescription: ${description}\n---\nx`);
			};
			const repo = path.join(root, "repo");
			fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
			write(path.join(root, ".agents", "agents"), "outside", "above the git root");
			write(path.join(root, "home", ".agents", "agents"), "shared", "from home");
			write(path.join(root, "home", ".agents", "agents"), "mine", "home");
			write(path.join(root, "agent", "agents"), "mine", "pi agent dir");
			write(path.join(repo, ".agents", "agents"), "near", "repo root");
			write(path.join(repo, "sub", ".agents", "agents"), "near", "sub dir");
			const catalog = discoverAgents({
				agentDir: path.join(root, "agent"),
				cwd: path.join(repo, "sub"),
				projectTrusted: true,
				homeDir: path.join(root, "home"),
				packages: [],
			});
			expect(findAgent(catalog, "shared")?.description).toBe("from home");
			expect(findAgent(catalog, "mine")?.description).toBe("pi agent dir");
			expect(findAgent(catalog, "near")).toMatchObject({ description: "sub dir", source: "project" });
			expect(findAgent(catalog, "outside")).toBeUndefined();
			const untrusted = discoverAgents({
				agentDir: path.join(root, "agent"),
				cwd: path.join(repo, "sub"),
				projectTrusted: false,
				homeDir: path.join(root, "home"),
				packages: [],
			});
			expect(findAgent(untrusted, "near")).toBeUndefined();
		});

		it("reads agents that installed pi packages declare, and only inside the package", () => {
			const pkg = path.join(root, "pkg");
			fs.mkdirSync(path.join(pkg, "agents"), { recursive: true });
			fs.mkdirSync(path.join(root, "evil"));
			fs.writeFileSync(path.join(root, "evil", "x.md"), "---\n---\nx");
			fs.writeFileSync(path.join(pkg, "agents", "packaged.md"), "---\ndescription: from a package\n---\nx");
			fs.writeFileSync(
				path.join(pkg, "package.json"),
				JSON.stringify({ name: "p", pi: { subagents: { agents: ["./agents", "../evil", "./missing"] } } }),
			);
			const diagnostics: { file: string; message: string }[] = [];
			expect(packageAgentFiles(pkg, diagnostics).map((f) => path.basename(f))).toEqual(["packaged.md"]);
			expect(diagnostics.map((d) => d.message)).toEqual([
				'agents path "../evil" is outside the package (ignored)',
				'agents path "./missing" does not exist',
			]);
			const legacy = path.join(root, "legacy");
			fs.mkdirSync(legacy);
			fs.writeFileSync(path.join(legacy, "old.md"), "---\n---\nx");
			fs.writeFileSync(path.join(legacy, "package.json"), JSON.stringify({ "pi-subagents": { agents: ["old.md"] } }));

			const options = {
				agentDir: path.join(root, "agent"),
				cwd: path.join(root, "proj"),
				homeDir: path.join(root, "home"),
			};
			const catalog = discoverAgents({
				...options,
				projectTrusted: true,
				packages: [
					{ root: pkg, scope: "user" },
					{ root: legacy, scope: "project" },
				],
			});
			expect(findAgent(catalog, "packaged")).toMatchObject({ description: "from a package", source: "package" });
			expect(findAgent(catalog, "old")?.source).toBe("package");
			// A user file of the same name wins over a package's agent.
			expect(findAgent(catalog, "scout")?.description).toBe("project scout");
			const untrusted = discoverAgents({
				...options,
				projectTrusted: false,
				packages: [{ root: legacy, scope: "project" }],
			});
			expect(findAgent(untrusted, "old")).toBeUndefined();
		});
	});

	it("ships general, scout, reviewer and worker, and formats a list", () => {
		expect(BUILTIN_AGENTS.map((a) => a.name)).toEqual(["general", "scout", "reviewer", "worker"]);
		expect(BUILTIN_AGENTS.find((a) => a.name === "reviewer")!.systemPrompt).toContain("Merge verdict");
		const scout = BUILTIN_AGENTS.find((a) => a.name === "scout")!;
		expect(scout.tools).not.toContain("edit");
		expect(formatAgentList(BUILTIN_AGENTS)).toMatch(/^- general: /);
	});
});
