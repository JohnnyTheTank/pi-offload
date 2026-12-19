/** `/offload doctor` and `/offload config`: what pi-offload sees and what is wrong. */
import { existsSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import type { AgentCatalog } from "../core/agents.ts";
import type { LoadedConfig } from "../core/config.ts";
import { isActive, type TaskManager } from "../core/task-manager.ts";
import { git, listOffloadWorktrees } from "../core/worktree.ts";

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
	sessionDir?: string;
	scratchpad?: { mode: "push" | "pull" | "off"; entries: number };
}

const ok = (text: string) => `  ✓ ${text}`;
const warn = (text: string) => `  ! ${text}`;
const info = (text: string) => `    ${text}`;

export async function doctorReport(input: DoctorInput): Promise<string> {
	const { config } = input.config;
	const lines: string[] = [`pi-offload doctor (pi ${VERSION}, node ${process.versions.node})`, ""];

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
