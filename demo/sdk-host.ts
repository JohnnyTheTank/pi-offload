/**
 * pi-offload in your own SDK host: a tiny terminal REPL around a pi AgentSession.
 *
 *   npm run demo:sdk
 *
 * Type normally to talk to the main agent – also while it or its subagents work.
 * Direct control (no LLM in between):
 *   /tasks [id]          list tasks or show one
 *   /steer <id> <text>   redirect a running task, or continue a finished one
 *   /cancel <id|all>     cancel tasks
 *   /log <id> [n]        what a subagent did (its transcript)
 *   /stop                abort the main agent's current turn
 *   /quit
 *
 * Models (provider/id[:thinking]):
 *   PI_OFFLOAD_MODEL           main agent (default google/gemini-flash-latest:low)
 *   PI_OFFLOAD_SUBAGENT_MODEL  subagents (default: same as the main agent)
 *   e.g. PI_OFFLOAD_MODEL=google/gemini-4-neon:high PI_OFFLOAD_SUBAGENT_MODEL=anthropic/claude-sonnet-5-5:medium
 * Credentials: GEMINI_API_KEY in ../.env, or anything pi knows (~/.pi/agent/auth.json, env vars).
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
	createOffload,
	formatTaskList,
	resolveModelSpec,
	type Task,
	type TranscriptEntry,
	taskDetail,
} from "../src/index.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.join(here, "..", ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const cwd = path.resolve(process.env.PI_OFFLOAD_CWD ?? path.join(here, "playground"));
const modelSpec = process.env.PI_OFFLOAD_MODEL ?? "google/gemini-flash-latest:low";
const subagentSpec = process.env.PI_OFFLOAD_SUBAGENT_MODEL;

// --- terminal helpers ---------------------------------------------------------
const c = (code: number) => (s: string) => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = c(2);
const cyan = c(36);
const green = c(32);
const red = c(31);
const yellow = c(33);
const bold = c(1);

// Created after setup: lines typed (or piped) earlier stay buffered in stdin instead of being lost.
let rl: readline.Interface | undefined;
/** Print above the input line without destroying what the user is typing. */
function log(text: string): void {
	if (rl && process.stdout.isTTY) {
		readline.clearLine(process.stdout, 0);
		readline.cursorTo(process.stdout, 0);
	}
	process.stdout.write(`${text}\n`);
	rl?.prompt(true);
}

// --- set up pi ----------------------------------------------------------------
const runtime = await ModelRuntime.create();
const find = (p: string, id: string) => runtime.getModel(p, id);
let main: ReturnType<typeof resolveModelSpec>;
let sub: ReturnType<typeof resolveModelSpec> | undefined;
try {
	main = resolveModelSpec(modelSpec, find);
	sub = subagentSpec ? resolveModelSpec(subagentSpec, find) : undefined;
} catch (err) {
	console.error(`${(err as Error).message} Check PI_OFFLOAD_MODEL / PI_OFFLOAD_SUBAGENT_MODEL.`);
	process.exit(1);
}
const model = main.model;
for (const m of [main.model, sub?.model]) {
	if (m && !runtime.hasConfiguredAuth(m.provider)) {
		console.error(
			`No credentials for "${m.provider}". Put the key into ${envFile} (see .env.example) or run pi auth login ${m.provider}.`,
		);
		process.exit(1);
	}
}

// Subagent model: an explicit option here; without it, createOffload would also read
// PI_OFFLOAD_SUBAGENT_MODEL itself, and otherwise use the main agent's model.
const offload = createOffload({ config: { maxConcurrent: 3 }, model: subagentSpec });
const loader = new DefaultResourceLoader({
	cwd,
	agentDir: getAgentDir(),
	// Only this extension, so the demo behaves the same on every machine.
	noExtensions: true,
	extensionFactories: [offload.extension],
});
await loader.reload();

const { session } = await createAgentSession({
	cwd,
	modelRuntime: runtime,
	model,
	thinkingLevel: main.thinkingLevel ?? "low",
	resourceLoader: loader,
	sessionManager: SessionManager.inMemory(cwd),
});
// Fires session_start: pi-offload loads its config files and agent definitions.
await session.bindExtensions({});

showMainAgent(session);
showTasks();

const label = (r: typeof main | undefined, fallback: string) =>
	r ? `${r.model.provider}/${r.model.id}:${r.thinkingLevel ?? fallback}` : "same as main";
log(
	`${bold("pi-offload SDK demo")} · main ${label(main, "low")} · subagents ${label(sub, session.thinkingLevel)} · cwd ${path.relative(process.cwd(), cwd) || "."}`,
);
log(
	dim(
		"Type to talk to the agent (also while it works). /tasks /steer <id> <text> /cancel <id|all> /log <id> /stop /quit",
	),
);

// --- input loop -----------------------------------------------------------------
rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: bold("you › ") });
rl.prompt();
rl.on("line", (line) => {
	const input = line.trim();
	if (!input) return rl?.prompt();
	handle(input).catch((err) => log(red(`error: ${(err as Error).message}`)));
	rl?.prompt();
});
rl.on("close", () => void quit());

async function handle(input: string): Promise<void> {
	const [cmd = "", ...args] = input.split(/\s+/);
	const arg = input.slice(cmd.length).trim();
	switch (cmd) {
		case "/quit":
		case "/exit":
			return quit();
		case "/tasks": {
			const task = arg ? offload.tasks.get(arg) : undefined;
			if (arg && !task) return log(red(`Unknown task "${arg}"`));
			return log(task ? taskDetail(task, 1500) : formatTaskList(offload.tasks.list()));
		}
		case "/steer": {
			const [id, ...words] = args;
			if (!id || !words.length) return log(yellow("Usage: /steer <id> <text>"));
			const task = await offload.tasks.steer(id, words.join(" "));
			return log(dim(`→ ${task.id} steered`));
		}
		case "/cancel": {
			if (!arg) return log(yellow("Usage: /cancel <id|all>"));
			if (arg === "all") {
				const done = await offload.tasks.cancelAll("user");
				return log(dim(`→ cancelled ${done.map((t) => t.id).join(", ") || "nothing"}`));
			}
			const task = await offload.tasks.cancel(arg, "user");
			return log(dim(`→ ${task.id} ${task.status}`));
		}
		case "/log": {
			const [id, n] = args;
			if (!id || !offload.tasks.get(id)) return log(yellow("Usage: /log <id> [entries]"));
			const entries = offload.tasks.transcript(id).slice(-(Number(n) || 20));
			return log(entries.map(formatEntry).join("\n") || dim("(empty)"));
		}
		case "/stop":
			await session.abort();
			return log(dim("→ main agent stopped"));
	}
	// Normal text goes to the main agent. While it streams, the message steers the current
	// run. Not awaited: prompt() resolves only when the run is over, and we want to keep typing.
	void session
		.prompt(input, session.isStreaming ? { streamingBehavior: "steer" } : undefined)
		.catch((err) => log(red(`agent error: ${(err as Error).message}`)));
}

async function quit(): Promise<never> {
	rl?.pause();
	await offload.tasks.shutdown();
	session.dispose();
	process.stdout.write("\n");
	process.exit(0);
}

// --- output -------------------------------------------------------------------
function showMainAgent(s: AgentSession): void {
	s.subscribe((event) => {
		if (event.type === "tool_execution_start") {
			const a = event.args as Record<string, unknown>;
			const hint =
				typeof a?.title === "string"
					? a.title
					: typeof a?.command === "string"
						? a.command
						: typeof a?.path === "string"
							? a.path
							: "";
			log(dim(`  ↳ ${event.toolName}${hint ? ` ${hint}` : ""}`));
		}
		if (event.type === "message_end") {
			const msg = event.message as {
				role: string;
				content: unknown;
				customType?: string;
				stopReason?: string;
				errorMessage?: string;
			};
			if (msg.role === "assistant") {
				const text = textOf(msg.content);
				if (text) log(`${cyan("pi  ›")} ${text}`);
				if (msg.stopReason === "error") log(red(`pi  › error: ${msg.errorMessage ?? "unknown"}`));
			}
			if (msg.role === "custom" && msg.customType === "offload-result") {
				const [head = "", ...body] = textOf(msg.content).split("\n");
				log(`${green(bold(head))}\n${dim(body.join("\n").trim().split("\n").slice(0, 12).join("\n"))}`);
			}
		}
	});
}

function showTasks(): void {
	const lastShown = new Map<string, string>();
	offload.tasks.on("update", (task: Task) => {
		const line = `${task.status}${task.activity ? ` · ${task.activity}` : ""}`;
		if (lastShown.get(task.id) === line || task.status === "done" || task.status === "failed") return;
		lastShown.set(task.id, line);
		log(dim(`  [${task.id} ${task.title}] ${line}`));
	});
	offload.tasks.on("finished", (task: Task) => {
		if (task.status === "failed") log(red(`  [${task.id}] failed: ${task.error ?? ""}`));
	});
}

function formatEntry(e: TranscriptEntry): string {
	switch (e.kind) {
		case "tool":
			return dim(`  ⚙ ${e.name} ${e.summary}`);
		case "tool_result":
			return e.isError ? red(`    ✗ ${e.text.split("\n")[0]}`) : dim(`    ↳ ${e.text.split("\n")[0]?.slice(0, 120)}`);
		case "assistant":
			return e.text;
		case "prompt":
		case "steer":
		case "continue":
			return yellow(`▸ ${e.kind}: ${e.text}`);
		default:
			return dim(`· ${e.text}`);
	}
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b?.type === "text")
		.map((b) => b.text as string)
		.join("")
		.trim();
}
