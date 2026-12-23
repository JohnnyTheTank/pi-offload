/** `/offload doctor` and `/offload config`: what pi-offload sees and what is wrong. */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import type { AgentCatalog } from "../core/agents.ts";
import type { LoadedConfig } from "../core/config.ts";
import { git, listOffloadWorktrees } from "../core/worktree.ts";
import { isActive, type TaskManager } from "../sdk/task-manager.ts";

export interface DoctorInput {
	cwd: string;
	agentDir: string;
	projectTrusted: boolean;
	config: LoadedConfig;
	agents: AgentCatalog;
	tasks: TaskManager;
	sharedRuntime: boolean;
	/** Resolved default subagent model, or the error resolving it. */
	model: { label?: string; error?: string };
	/** One line per model tier, e.g. "fast: google/gemini-flash:low". */
	tiers?: string[];
	extensionPaths: string[];
	/** Tools of other extensions that start subagents too, e.g. "subagent (/path/to/extension)". */
	otherDelegation?: string[];
	sessionDir?: string;
	scratchpad?: { mode: "push" | "pull" | "off"; entries: number };
}

const ok = (text: string) => `  ✓ ${text}`;
const warn = (text: string) => `  ! ${text}`;
const info = (text: string) => `    ${text}`;

/** The oldest pi the tests run against. */
const MIN_PI = "1.10.0";

/** Names under which other extensions offer subagents. */
const DELEGATION_TOOLS = /^(subagents?|agent|task|spawn_?agent|dispatch_?agent)$/i;

/** This package's version. package.json is two levels up from `src/extension` and from `dist/extension`. */
export function offloadVersion(): string {
	try {
		const file = new URL("../../package.json", import.meta.url);
		return String((JSON.parse(readFileSync(file, "utf8")) as { version?: string }).version ?? "unknown");
	} catch {
		return "unknown"; // bundled into a host
	}
}

/** Whether version `a` is older than `b`. Pre-release tags are ignored. */
export function olderThan(a: string, b: string): boolean {
	const parts = (v: string) => v.split(/[-+]/)[0]!.split(".").map(Number);
	const [x, y] = [parts(a), parts(b)];
	for (let i = 0; i < 3; i++) {
		const diff = (x[i] ?? 0) - (y[i] ?? 0);
		if (diff) return diff < 0;
	}
	return false;
}

/** Tools of other extensions that start subagents too. With two, the main agent has to choose. */
export function otherDelegationTools(tools: readonly { name: string; sourceInfo?: { path?: string } }[]): string[] {
	return tools
		.filter((t) => DELEGATION_TOOLS.test(t.name))
		.map((t) => (t.sourceInfo?.path ? `${t.name} (${t.sourceInfo.path})` : t.name));
}

export async function doctorReport(input: DoctorInput): Promise<string> {
	const { config } = input.config;
	const lines: string[] = [
		`pi-offload doctor (pi-offload ${offloadVersion()}, pi ${VERSION}, node ${process.versions.node}, ${process.platform})`,
		"",
	];
	if (olderThan(VERSION, MIN_PI))
		lines.push(warn(`pi ${VERSION} is older than ${MIN_PI}, the oldest version pi-offload is tested with`), "");

	lines.push("Model");
	if (input.model.error) lines.push(warn(`default subagent model: ${input.model.error}`));
	else lines.push(ok(`default subagent model: ${input.model.label ?? "same as the main agent"}`));
	for (const tier of input.tiers ?? [])
		lines.push(tier.includes("not available") ? warn(`tier ${tier}`) : info(`tier ${tier}`));
	lines.push(
		input.sharedRuntime
			? ok("subagents share the main session's credentials and providers")
			: warn("could not reach the main session's model runtime; subagents create their own from the agent directory"),
	);

	lines.push("", "Configuration");
	lines.push(
		info(`global:  ${input.config.files.global}${existsSync(input.config.files.global) ? "" : " (not present)"}`),
	);
	lines.push(
		info(`project: ${input.config.files.project ?? (input.projectTrusted ? "none" : "ignored (project not trusted)")}`),
	);
	if (!input.config.diagnostics.length) lines.push(ok("config files are valid"));
	for (const d of input.config.diagnostics) lines.push(warn(`${d.file}: ${d.message}`));

	lines.push("", "Subagent capabilities");
	lines.push(
		config.extensions === "inherit"
			? ok("extensions: inherited from the main agent (settings, packages, extension dirs)")
			: warn('extensions: "none" — subagents get only pi\'s built-in tools'),
	);
	lines.push(
		config.mcp && config.extensions === "inherit"
			? ok("MCP servers: connected in subagents")
			: warn("MCP servers: off"),
	);
	if (path.resolve(input.agentDir) !== path.resolve(getAgentDir())) {
		lines.push(
			warn(`pi's MCP extension reads mcp.json from ${getAgentDir()}, not ${input.agentDir} (set PI_CODING_AGENT_DIR)`),
		);
	}
	if (input.otherDelegation?.length) {
		lines.push(
			warn(`other extensions start subagents too: ${input.otherDelegation.join(", ")}`),
			info("keep one of them, so the main agent has one way to delegate"),
		);
	}
	if (input.extensionPaths.length) lines.push(info(`passed on from -e: ${input.extensionPaths.join(", ")}`));

	lines.push("", `Agents (${input.agents.agents.length})`);
	for (const a of input.agents.agents) {
		const where = a.filePath ? ` · ${a.filePath}` : "";
		lines.push(info(`${a.name} (${a.source})${a.model ? ` · ${a.model}` : ""}${where}`));
	}
	if (input.agents.dirs.all.length) lines.push(info(`searched: ${input.agents.dirs.all.join(", ")}`));
	for (const d of input.agents.diagnostics) lines.push(warn(`${d.file}: ${d.message}`));

	lines.push("", "Persistence");
	if (!config.persistSessions) lines.push(warn("sessions are not saved: tasks cannot be continued after a restart"));
	else if (input.sessionDir) {
		const count = existsSync(input.sessionDir)
			? readdirSync(input.sessionDir).filter((f) => f.endsWith(".jsonl")).length
			: 0;
		lines.push(ok(`saving subagent sessions in ${input.sessionDir} (${count} so far)`));
		const root = path.dirname(input.sessionDir);
		if (existsSync(root))
			lines.push(
				info(`${readdirSync(root).length} session folder(s) kept; cleanup after ${config.sessionRetentionDays} days`),
			);
	}

	lines.push("", "Git worktrees");
	const repo = await git(input.cwd, ["rev-parse", "--show-toplevel"]);
	if (repo.code !== 0) lines.push(info("not a git repository: worktree isolation unavailable here"));
	else {
		const worktrees = await listOffloadWorktrees(input.cwd);
		const used = new Set(
			input.tasks
				.list()
				.filter((t) => isActive(t.status) || (t.worktree && !t.worktree.removed))
				.flatMap((t) => (t.worktree ? [realPath(t.worktree.path)] : [])),
		);
		const stale = worktrees.filter((w) => !used.has(realPath(w.path)));
		lines.push(ok(`repository ${repo.stdout.trim()}`));
		if (stale.length) {
			lines.push(warn(`${stale.length} worktree(s) not used by a task:`));
			for (const w of stale) lines.push(info(`${w.branch}  ${w.path}  (git worktree remove ${w.path})`));
		} else lines.push(ok("no stale worktrees"));
	}

	const tasks = input.tasks.list();
	if (input.scratchpad) {
		const { mode, entries } = input.scratchpad;
		const how =
			mode === "push"
				? "new entries reach running subagents before their next step"
				: mode === "pull"
					? "subagents see entries when a run starts and with scratchpad_read"
					: "turned off";
		lines.push("", "Scratchpad");
		lines.push(mode === "off" ? info(how) : ok(`${mode}: ${how}`));
		if (mode !== "off") lines.push(info(`${entries} entr${entries === 1 ? "y" : "ies"} in this session`));
	}

	lines.push("", "Tasks");
	lines.push(
		info(`${tasks.length} total, ${input.tasks.active().length} active, limit ${input.tasks.maxConcurrent} at once`),
	);
	return lines.join("\n");
}

export function configReport(loaded: LoadedConfig): string {
	const rows = Object.entries(loaded.config).map(([key, value]) => {
		const source = loaded.sources[key as keyof typeof loaded.sources];
		return `  ${key.padEnd(22)} ${JSON.stringify(value ?? null).padEnd(18)} ${source}`;
	});
	return [
		"pi-offload settings (value, source)",
		...rows,
		"",
		`global file:  ${loaded.files.global}`,
		`project file: ${loaded.files.project ?? "none"}`,
	].join("\n");
}

/** Resolves symlinks such as macOS's /var -> /private/var, so paths from git and from tasks compare equal. */
function realPath(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}
