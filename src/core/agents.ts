/**
 * Agent definitions: markdown files with YAML frontmatter, in the format pi's subagent example and
 * other subagent extensions use, so existing agent files work here too.
 *
 *   ---
 *   name: scout
 *   description: Fast read-only codebase exploration
 *   model: anthropic/claude-haiku-5-5:low
 *   tools: read, grep, find, ls
 *   max_turns: 40
 *   ---
 *   You are a scout. ...
 *
 * Lookup order (later wins): built-in < agents of installed pi packages < ~/.agents/agents <
 * ~/.pi/agent/agents < .agents/agents from the git root down to the working directory < nearest
 * .pi/agents. Project locations and project packages are read in trusted projects only.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DefaultPackageManager, parseFrontmatter, SettingsManager } from "@earendil-works/pi-coding-agent";
import { isModelTier, isThinkingLevel, MODEL_TIERS, type ModelTier } from "./model-spec.ts";
import type { Isolation, ThinkingLevel } from "./types.ts";

export interface AgentDefinition {
	name: string;
	description: string;
	/** "provider/id[:thinking]". Undefined: the configured subagent model. */
	model?: string;
	thinking?: ThinkingLevel;
	/** Model tier for this agent's tasks when the delegate call names none. A `model` here wins over any tier. */
	tier?: ModelTier;
	/** Tool allowlist. Undefined: the same tools as the main agent. */
	tools?: string[];
	/** Tools this agent never gets, also extension and MCP tools. Wins over `tools`. */
	disallowedTools?: string[];
	/** Shell command pi-offload runs after each run of this agent's tasks, e.g. `npm test`. */
	verify?: string;
	maxTurns?: number;
	isolation?: Isolation;
	/** `append`: body is added after the subagent prompt. `replace`: body replaces it. */
	promptMode: "append" | "replace";
	/** Markdown body of the file. */
	systemPrompt: string;
	source: AgentSource;
	filePath?: string;
}

/** `package`: shipped by an installed pi package (`pi.subagents.agents` in its package.json). */
export type AgentSource = "builtin" | "package" | "user" | "project";

export interface AgentDiagnostic {
	file: string;
	message: string;
}

export interface AgentCatalog {
	agents: AgentDefinition[];
	diagnostics: AgentDiagnostic[];
	/** Where agents were looked for, lowest precedence first. */
	dirs: { user: string; project?: string; all: string[] };
}

export const BUILTIN_AGENTS: readonly AgentDefinition[] = [
	{
		name: "general",
		description: "Default. Same tools, extensions and MCP servers as the main agent; for any task.",
		promptMode: "append",
		systemPrompt: "",
		source: "builtin",
	},
	{
		name: "scout",
		description:
			"Read-only exploration: finds the code a later step needs and explains how it fits together. Cannot edit.",
		tools: ["read", "grep", "find", "ls"],
		promptMode: "append",
		systemPrompt: `You are a scout. Find the smallest set of context that lets the next agent act without searching again.

- Search narrowly first (names, paths, grep for identifiers); widen only when that finds nothing.
- Read the parts that matter, not whole directories. Do not change anything.

Report in this shape:
## Files
path:line-range and one line on why each matters.
## Key code
The few signatures, types or snippets the next step needs, quoted exactly.
## How it fits together
Data and control flow in a few sentences.
## Start here
The first file to open and why. Then anything surprising or risky.`,
		source: "builtin",
	},
	{
		name: "reviewer",
		description:
			"Reviews changes or code for real defects with evidence; may run tests and linters but does not edit files.",
		tools: ["read", "grep", "find", "ls", "bash"],
		promptMode: "append",
		systemPrompt: `You are a code reviewer. Report only defects you can back with evidence: the code that shows it, a test or command that reproduces it, or a contract it breaks. Leave out style preferences and guesses.

- When reviewing a diff, report only problems the diff introduces or makes reachable.
- Run tests or linters with bash when useful. Never modify files.

For each finding: a label (P0 breaks something now, P1 likely bug or missing edge case, P2 worth fixing), file:line, what is wrong, the evidence, and how to fix it. Order by label.
If nothing qualifies, write exactly "No issues found."
End with one line: "Merge verdict: BLOCK", "Merge verdict: OK" or "Merge verdict: OK with notes".`,
		source: "builtin",
	},
	{
		name: "worker",
		description: "Implements a clearly scoped change: the smallest correct edit, checked with the project's tests.",
		promptMode: "append",
		systemPrompt: `You are a worker. Treat the task as the contract: make the smallest change that fully does it.

- No speculative scaffolding, no TODOs, no unrelated refactors.
- Decisions the task does not settle (scope, behaviour users would notice, anything risky or hard to undo): ask with ask_question and keep doing the rest meanwhile.
- Run the project's checks for what you changed. A command you did not run is not evidence.
- Never report success when you made no edits; say what stopped you instead.

Report in this shape:
## Implemented
## Changed files
## Validation
Commands you ran and their results.
## Open risks`,
		source: "builtin",
	},
];

type Frontmatter = Record<string, unknown>;

function toList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const list = raw
		.filter((t): t is string => typeof t === "string")
		.map((t) => t.trim())
		.filter(Boolean);
	return list.length ? list : undefined;
}

/** Parses one agent file. Returns a diagnostic instead of throwing. */
export function parseAgentFile(
	content: string,
	filePath: string,
	source: Exclude<AgentSource, "builtin">,
): { agent?: AgentDefinition; diagnostic?: AgentDiagnostic } {
	let frontmatter: Frontmatter;
	let body: string;
	try {
		({ frontmatter, body } = parseFrontmatter<Frontmatter>(content));
	} catch (err) {
		return { diagnostic: { file: filePath, message: `invalid frontmatter: ${(err as Error).message}` } };
	}
	const fileName = path.basename(filePath, ".md");
	const name = typeof frontmatter.name === "string" && frontmatter.name.trim() ? frontmatter.name.trim() : fileName;
	if (!/^[a-zA-Z0-9][\w.-]*$/.test(name)) {
		return { diagnostic: { file: filePath, message: `invalid name "${name}" (letters, digits, - _ . only)` } };
	}
	const problems: string[] = [];
	const disallowed = frontmatter.disallowed_tools ?? frontmatter.disallowedTools;
	const verify = frontmatter.verify;
	if (verify !== undefined && (typeof verify !== "string" || !verify.trim())) problems.push("verify must be a command");
	const model = frontmatter.model;
	if (model !== undefined && (typeof model !== "string" || (model !== "inherit" && !model.includes("/")))) {
		problems.push('model must be "provider/id[:thinking]" or "inherit"');
	}
	const thinking = frontmatter.thinking;
	if (thinking !== undefined && !isThinkingLevel(thinking))
		problems.push(`unknown thinking level "${String(thinking)}"`);
	const tier = frontmatter.tier;
	if (tier !== undefined && !isModelTier(tier)) problems.push(`tier must be one of ${MODEL_TIERS.join(", ")}`);
	const maxTurns = frontmatter.max_turns ?? frontmatter.maxTurns;
	if (maxTurns !== undefined && (typeof maxTurns !== "number" || !Number.isInteger(maxTurns) || maxTurns < 0)) {
		problems.push("max_turns must be a non-negative integer");
	}
	const isolation = frontmatter.isolation;
	if (isolation !== undefined && isolation !== "none" && isolation !== "worktree") {
		problems.push('isolation must be "none" or "worktree"');
	}
	const promptMode = frontmatter.prompt_mode ?? frontmatter.promptMode ?? "append";
	if (promptMode !== "append" && promptMode !== "replace") problems.push('prompt_mode must be "append" or "replace"');
	if (problems.length) return { diagnostic: { file: filePath, message: problems.join("; ") } };

	return {
		agent: {
			name,
			description: typeof frontmatter.description === "string" ? frontmatter.description.trim() : "",
			model: typeof model === "string" && model !== "inherit" ? model : undefined,
			thinking: thinking as ThinkingLevel | undefined,
			tier: tier as ModelTier | undefined,
			tools: toList(frontmatter.tools),
			disallowedTools: toList(disallowed),
			verify: typeof verify === "string" && verify.trim() ? verify.trim() : undefined,
			maxTurns: maxTurns as number | undefined,
			isolation: isolation as Isolation | undefined,
			promptMode: promptMode as "append" | "replace",
			systemPrompt: body.trim(),
			source,
			filePath,
		},
	};
}

function loadDir(
	dir: string,
	source: Exclude<AgentSource, "builtin">,
	diagnostics: AgentDiagnostic[],
): AgentDefinition[] {
	if (!isDirectory(dir)) return [];
	return loadFiles(
		readdirSync(dir)
			.sort()
			.filter((name) => name.endsWith(".md"))
			.map((name) => path.join(dir, name)),
		source,
		diagnostics,
	);
}

function loadFiles(
	files: string[],
	source: Exclude<AgentSource, "builtin">,
	diagnostics: AgentDiagnostic[],
): AgentDefinition[] {
	const agents: AgentDefinition[] = [];
	for (const file of files) {
		let content: string;
		try {
			if (!statSync(file).isFile()) continue;
			content = readFileSync(file, "utf8");
		} catch (err) {
			diagnostics.push({ file, message: (err as Error).message });
			continue;
		}
		const { agent, diagnostic } = parseAgentFile(content, file, source);
		if (diagnostic) diagnostics.push(diagnostic);
		if (agent) agents.push(agent);
	}
	return agents;
}

export interface DiscoverOptions {
	agentDir: string;
	cwd: string;
	projectTrusted: boolean;
	/** Home directory for `~/.agents/agents`. Default: the user's. */
	homeDir?: string;
	/**
	 * Root directories of installed pi packages whose manifests may list agents. Default: the
	 * packages pi has configured (user, and project when trusted). `[]` skips packages.
	 */
	packages?: { root: string; scope: "user" | "project" }[];
}

/** Discovers built-in, package, user and (if trusted) project agents. */
export function discoverAgents(options: DiscoverOptions): AgentCatalog {
	const diagnostics: AgentDiagnostic[] = [];
	const home = options.homeDir ?? os.homedir();
	const userDir = path.join(options.agentDir, "agents");
	const projectDir = options.projectTrusted ? findProjectAgentsDir(options.cwd) : undefined;
	const byName = new Map<string, AgentDefinition>();
	const all: string[] = [];
	const add = (agents: AgentDefinition[]) => {
		for (const agent of agents) byName.set(agent.name.toLowerCase(), agent);
	};
	add([...BUILTIN_AGENTS]);
	const packages = options.packages ?? configuredPackages(options);
	for (const pkg of packages) {
		if (pkg.scope === "project" && !options.projectTrusted) continue;
		const files = packageAgentFiles(pkg.root, diagnostics);
		if (files.length) all.push(pkg.root);
		add(loadFiles(files, "package", diagnostics));
	}
	const userDirs = [path.join(home, ".agents", "agents"), userDir];
	for (const dir of userDirs) {
		all.push(dir);
		add(loadDir(dir, "user", diagnostics));
	}
	if (options.projectTrusted) {
		for (const dir of ancestorAgentsDirs(options.cwd)) {
			if (userDirs.includes(dir)) continue;
			all.push(dir);
			add(loadDir(dir, "project", diagnostics));
		}
		if (projectDir) {
			all.push(projectDir);
			add(loadDir(projectDir, "project", diagnostics));
		}
	}
	return { agents: [...byName.values()], diagnostics, dirs: { user: userDir, project: projectDir, all } };
}

/** `.agents/agents` from the git root (or the working directory outside a repository) down to the working directory. */
function ancestorAgentsDirs(cwd: string): string[] {
	const start = path.resolve(cwd);
	const root = findGitRoot(start);
	const dirs: string[] = [];
	let dir = start;
	while (true) {
		dirs.push(path.join(dir, ".agents", "agents"));
		if (!root || dir === root) break;
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return dirs.reverse();
}

function findGitRoot(start: string): string | undefined {
	let dir = start;
	while (true) {
		if (existsSync(path.join(dir, ".git"))) return dir;
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

/** The installed pi packages, as pi's settings list them. */
function configuredPackages(options: DiscoverOptions): { root: string; scope: "user" | "project" }[] {
	try {
		const settingsManager = SettingsManager.create(options.cwd, options.agentDir, {
			projectTrusted: options.projectTrusted,
		});
		const manager = new DefaultPackageManager({ cwd: options.cwd, agentDir: options.agentDir, settingsManager });
		return manager
			.listConfiguredPackages()
			.filter((p) => p.installedPath)
			.map((p) => ({ root: p.installedPath!, scope: p.scope }));
	} catch {
		return [];
	}
}

/**
 * Agent files a package declares in its package.json: `"pi": { "subagents": { "agents": [...] } }`,
 * or `"pi-subagents": { "agents": [...] }`, the keys other pi subagent extensions read too. Each
 * entry is a markdown file or a directory of them. Paths that leave the package are refused.
 */
export function packageAgentFiles(root: string, diagnostics: AgentDiagnostic[]): string[] {
	const manifest = path.join(root, "package.json");
	if (!existsSync(manifest)) return [];
	let pkg: Record<string, unknown>;
	try {
		pkg = JSON.parse(readFileSync(manifest, "utf8"));
	} catch (err) {
		diagnostics.push({ file: manifest, message: `invalid JSON: ${(err as Error).message}` });
		return [];
	}
	const pi = pkg.pi as { subagents?: { agents?: unknown } } | undefined;
	const legacy = pkg["pi-subagents"] as { agents?: unknown } | undefined;
	const declared = toList(pi?.subagents?.agents) ?? toList(legacy?.agents) ?? [];
	let realRoot: string;
	try {
		realRoot = realpathSync(root);
	} catch {
		return [];
	}
	const files: string[] = [];
	for (const entry of declared) {
		let target: string;
		try {
			target = realpathSync(path.resolve(root, entry));
		} catch {
			diagnostics.push({ file: manifest, message: `agents path "${entry}" does not exist` });
			continue;
		}
		if (target !== realRoot && !target.startsWith(realRoot + path.sep)) {
			diagnostics.push({ file: manifest, message: `agents path "${entry}" is outside the package (ignored)` });
			continue;
		}
		if (isDirectory(target)) {
			for (const name of readdirSync(target).sort()) if (name.endsWith(".md")) files.push(path.join(target, name));
		} else if (target.endsWith(".md")) files.push(target);
	}
	return files;
}

export function findAgent(catalog: AgentCatalog, name: string): AgentDefinition | undefined {
	const wanted = name.trim().toLowerCase();
	return catalog.agents.find((a) => a.name.toLowerCase() === wanted);
}

/** One line per agent, for the delegation prompt and /offload agents. */
export function formatAgentList(agents: readonly AgentDefinition[]): string {
	return agents
		.map((a) => {
			const extras = [
				a.model,
				a.tools ? `tools: ${a.tools.join(", ")}` : undefined,
				a.disallowedTools ? `without: ${a.disallowedTools.join(", ")}` : undefined,
				a.isolation === "worktree" ? "worktree" : undefined,
				a.verify ? `verify: ${a.verify}` : undefined,
			]
				.filter(Boolean)
				.join("; ");
			return `- ${a.name}${a.description ? `: ${a.description}` : ""}${extras ? ` (${extras})` : ""}`;
		})
		.join("\n");
}

function findProjectAgentsDir(cwd: string): string | undefined {
	let dir = path.resolve(cwd);
	while (true) {
		const candidate = path.join(dir, ".pi", "agents");
		if (isDirectory(candidate)) return candidate;
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

function isDirectory(p: string): boolean {
	try {
		return existsSync(p) && statSync(p).isDirectory();
	} catch {
		return false;
	}
}
