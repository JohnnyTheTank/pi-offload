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
 * Lookup order (later wins): built-in < ~/.pi/agent/agents/*.md < nearest .pi/agents/*.md (trusted
 * projects only).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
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
	maxTurns?: number;
	isolation?: Isolation;
	/** `append`: body is added after the subagent prompt. `replace`: body replaces it. */
	promptMode: "append" | "replace";
	/** Markdown body of the file. */
	systemPrompt: string;
	source: "builtin" | "user" | "project";
	filePath?: string;
}

export interface AgentDiagnostic {
	file: string;
	message: string;
}

export interface AgentCatalog {
	agents: AgentDefinition[];
	diagnostics: AgentDiagnostic[];
	dirs: { user: string; project?: string };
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
		description: "Read-only exploration: finds code, explains how things work, reports file paths. Cannot edit.",
		tools: ["read", "grep", "find", "ls"],
		promptMode: "append",
		systemPrompt:
			"You are a scout. Explore quickly and report what you found: relevant files with paths and line numbers, how the pieces connect, and anything surprising. Do not try to change anything.",
		source: "builtin",
	},
	{
		name: "reviewer",
		description: "Reviews changes or code for bugs and risks; may run tests and linters but does not edit files.",
		tools: ["read", "grep", "find", "ls", "bash"],
		promptMode: "append",
		systemPrompt:
			"You are a code reviewer. Find real problems: bugs, missing edge cases, broken contracts, security issues, missing tests. Run tests or linters with bash when useful, but never modify files. Report findings ordered by severity, each with file:line, what is wrong and how to fix it. Say plainly when you found nothing.",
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
	source: "user" | "project",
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
			maxTurns: maxTurns as number | undefined,
			isolation: isolation as Isolation | undefined,
			promptMode: promptMode as "append" | "replace",
			systemPrompt: body.trim(),
			source,
			filePath,
		},
	};
}

function loadDir(dir: string, source: "user" | "project", diagnostics: AgentDiagnostic[]): AgentDefinition[] {
	if (!isDirectory(dir)) return [];
	const agents: AgentDefinition[] = [];
	for (const name of readdirSync(dir).sort()) {
		if (!name.endsWith(".md")) continue;
		const file = path.join(dir, name);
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

/** Discovers built-in, user and (if trusted) project agents. */
export function discoverAgents(options: { agentDir: string; cwd: string; projectTrusted: boolean }): AgentCatalog {
	const diagnostics: AgentDiagnostic[] = [];
	const userDir = path.join(options.agentDir, "agents");
	const projectDir = options.projectTrusted ? findProjectAgentsDir(options.cwd) : undefined;
	const byName = new Map<string, AgentDefinition>();
	for (const agent of BUILTIN_AGENTS) byName.set(agent.name, agent);
	for (const agent of loadDir(userDir, "user", diagnostics)) byName.set(agent.name, agent);
	if (projectDir) for (const agent of loadDir(projectDir, "project", diagnostics)) byName.set(agent.name, agent);
	return { agents: [...byName.values()], diagnostics, dirs: { user: userDir, project: projectDir } };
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
				a.isolation === "worktree" ? "worktree" : undefined,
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
