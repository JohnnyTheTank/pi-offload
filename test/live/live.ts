/**
 * Live check against real models: the demo scenario with assertions. Not part of `npm test`.
 * Costs a little money (a few cents with fast models).
 *
 *   npm run test:live
 *   PI_OFFLOAD_MODEL=google/gemini-4-neon:high PI_OFFLOAD_SUBAGENT_MODEL=anthropic/claude-sonnet-5-5:medium npm run test:live
 *
 * Needs the providers' keys in .env (see .env.example) or pi's auth.json.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { createOffload, formatCost, type Offload, resolveModelSpec, type Task } from "../../src/index.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const envFile = path.join(repoRoot, ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const mainSpec = process.env.PI_OFFLOAD_MODEL ?? "google/gemini-flash-latest:low";
const subSpec = process.env.PI_OFFLOAD_SUBAGENT_MODEL;
const TASK_TIMEOUT = 6 * 60_000;

// --- workspace: a git copy of the playground, an agent dir with one MCP server --------------
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-offload-live-")));
const cwd = path.join(root, "playground");
const agentDir = path.join(root, "agent");
fs.cpSync(path.join(repoRoot, "demo", "playground"), cwd, { recursive: true });
const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
git("init", "-q", "-b", "main");
git("add", "-A");
git("-c", "user.name=live", "-c", "user.email=live@localhost", "commit", "-q", "-m", "playground");
fs.mkdirSync(agentDir, { recursive: true });
fs.writeFileSync(
	path.join(agentDir, "mcp.json"),
	JSON.stringify({
		mcpServers: {
			probe: {
				command: process.execPath,
				args: [path.join(repoRoot, "test", "fixtures", "mcp-server.mjs")],
				exposure: "direct",
			},
		},
	}),
);

// Credentials from the real agent dir and env; everything else from the temp agent dir.
const runtime = await ModelRuntime.create();
process.env.PI_CODING_AGENT_DIR = agentDir;
const find = (p: string, id: string) => runtime.getModel(p, id);
const main = resolveModelSpec(mainSpec, find);
const sub = subSpec ? resolveModelSpec(subSpec, find) : undefined;
for (const m of [main.model, sub?.model]) {
	if (m && !runtime.hasConfiguredAuth(m.provider)) {
		console.error(`No credentials for "${m.provider}". Add the key to .env (see .env.example).`);
		process.exit(2);
	}
}
const sessionsDir = path.join(root, "sessions");

// --- helpers ---------------------------------------------------------------------------------
const results: { step: string; ok: boolean; note: string }[] = [];
async function step(name: string, fn: () => Promise<string | undefined>): Promise<void> {
	const started = Date.now();
	process.stdout.write(`… ${name}\n`);
	try {
		const note = (await fn()) ?? "";
		results.push({ step: name, ok: true, note: `${note} (${Math.round((Date.now() - started) / 1000)}s)` });
		console.log(`✓ ${name} ${note}`);
	} catch (err) {
		results.push({ step: name, ok: false, note: (err as Error).message });
		console.log(`✗ ${name}: ${(err as Error).message}`);
	}
}
function check(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}
async function until<T>(fn: () => T | undefined, what: string, timeout = TASK_TIMEOUT): Promise<T> {
	const end = Date.now() + timeout;
	while (Date.now() < end) {
		const value = fn();
		if (value) return value;
		await new Promise((r) => setTimeout(r, 500));
	}
	throw new Error(`timed out waiting for ${what}`);
}
/** Wait until a task ended and its bookkeeping (worktree commit, "finished") is done. */
async function settled(o: Offload, id: string): Promise<Task> {
	const task = await until(() => {
		const t = o.tasks.get(id);
		return t && !["queued", "running"].includes(t.status) ? t : undefined;
	}, `${id} to finish`);
	await o.tasks.idle(); // the scenario runs one task at a time
	return task;
}
const testsPass = () => {
	try {
		execFileSync("node", ["--test"], { cwd, stdio: "pipe" });
		return true;
	} catch {
		return false;
	}
};

async function open(sessionManager: SessionManager): Promise<{ offload: Offload; session: AgentSession }> {
	const offload = createOffload({ agentDir, model: sub?.model, thinkingLevel: sub?.thinkingLevel });
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		noExtensions: true,
		extensionFactories: [offload.extension],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime: runtime,
		model: main.model,
		thinkingLevel: main.thinkingLevel ?? "low",
		resourceLoader: loader,
		sessionManager,
	});
	await session.bindExtensions({});
	return { offload, session };
}
const newTaskAfter = async (o: Offload, before: number, what: string): Promise<Task> =>
	until(() => o.tasks.list()[before], `the main agent to delegate ${what}`, 120_000);

// --- the scenario ----------------------------------------------------------------------------
console.log(`main ${mainSpec} · subagents ${subSpec ?? "same"} · ${cwd}`);
let { offload, session } = await open(SessionManager.create(cwd, sessionsDir));
let fixId = "";

let steeredWhile = "";

await step("main agent delegates and stays responsive", async () => {
	check(!testsPass(), "the playground tests should fail before the fix");
	const t0 = Date.now();
	await session.prompt("Fix the failing tests in this project. Do not change the tests.");
	const task = await newTaskAfter(offload, 0, "the fix");
	fixId = task.id;
	const turn = Math.round((Date.now() - t0) / 1000);
	// Steer right away, while the subagent is most likely still working.
	steeredWhile = offload.tasks.get(fixId)?.status ?? "";
	await offload.tasks.steer(fixId, "Also add a `@since 0.2.0` tag to the JSDoc comment of every exported function.");
	await session.prompt("Without delegating: what does topWords do? One sentence.");
	const answer = session.getLastAssistantText() ?? "";
	check(answer.length > 10, "no answer to the side question");
	return `${fixId} started, first turn ${turn}s, side question answered while ${fixId} was ${offload.tasks.get(fixId)?.status}`;
});

await step("steering reaches the running subagent", async () => {
	const done = await settled(offload, fixId);
	check(done.status === "done", `fix task ${done.status}: ${done.error ?? ""}`);
	check(testsPass(), "playground tests still fail");
	const steer = offload.tasks.transcript(fixId).find((e) => e.kind === "steer");
	check(steer, "no steer in the transcript");
	const source = fs.readFileSync(path.join(cwd, "src", "textstats.js"), "utf8");
	const tags = (source.match(/@since 0\.2\.0/g) ?? []).length;
	check(tags >= 4, `the steer was not followed: ${tags} @since tags`);
	return `steered while ${steeredWhile}, ${done.runs} run(s); tests pass; ${tags} @since tags; ${formatCost(done.usage.cost) || "$0"}`;
});

await step("the result reaches the main agent on its own", async () => {
	await until(
		() =>
			session.messages.some(
				(m) => (m as { customType?: string }).customType === "offload-result" && JSON.stringify(m).includes(fixId),
			),
		"the result message",
		60_000,
	);
	await until(() => !session.isStreaming, "the main agent's summary turn", 120_000);
	return "summary turn ran";
});

await step("a subagent uses an MCP server", async () => {
	const before = offload.tasks.list().length;
	await session.prompt(
		"Delegate this to a subagent: call the echo tool of the probe MCP server with the text 'live-check' and report its exact output.",
	);
	const task = await newTaskAfter(offload, before, "the MCP task");
	const done = await settled(offload, task.id);
	check(done.status === "done", `MCP task ${done.status}`);
	const used = offload.tasks
		.transcript(task.id)
		.some((e) => e.kind === "tool_result" && e.text.includes("mcp echo: live-check"));
	check(used, "the subagent did not call mcp__probe__echo");
	return task.id;
});

await step("the scout agent explores read-only", async () => {
	const before = offload.tasks.list().length;
	await session.prompt("Use the scout agent to list the exported functions of src/textstats.js.");
	const task = await newTaskAfter(offload, before, "the scout task");
	check(task.agent === "scout", `agent was ${task.agent}`);
	const done = await settled(offload, task.id);
	check(done.status === "done", `scout task ${done.status}`);
	const edits = offload.tasks
		.transcript(task.id)
		.filter((e) => e.kind === "tool" && ["edit", "write"].includes(e.name));
	check(edits.length === 0, "scout edited files");
	return task.id;
});

await step("a worktree task leaves a branch", async () => {
	const before = offload.tasks.list().length;
	await session.prompt(
		'Delegate with worktree isolation: create NOTES.md containing the single line "hello from a worktree".',
	);
	const task = await newTaskAfter(offload, before, "the worktree task");
	const done = await settled(offload, task.id);
	check(done.status === "done", `worktree task ${done.status}: ${done.error ?? ""}`);
	const branch = done.worktree?.branch;
	check(branch && (done.worktree?.commits ?? 0) > 0, "no commits on a worktree branch");
	check(git("show", `${branch}:NOTES.md`).includes("hello"), "NOTES.md missing on the branch");
	check(!fs.existsSync(path.join(cwd, "NOTES.md")), "NOTES.md leaked into the main checkout");
	return branch;
});

await step("two parallel tasks coordinate through the scratchpad", async () => {
	const name = `wordLengthMedian${Math.random().toString(36).slice(2, 7)}`;
	const before = offload.tasks.list().length;
	await session.prompt(
		[
			"Start these two background tasks at the same time (two delegate calls in this turn, no isolation), then stop:",
			"1. Title 'helper'. Task: create src/median.js that exports one function returning the median word length of a string. " +
				"Another task decides the function's name and posts it on the scratchpad. Use exactly that name. If it is not there yet, " +
				"run `sleep 5` and check again with scratchpad_read, up to 12 times. Do not choose a name yourself.",
			`2. Title 'naming'. Task: post on the scratchpad, topic "naming", that the median word length function must be named ${name}. Then reply "posted".`,
		].join("\n"),
	);
	const helper = await until(
		() =>
			offload.tasks
				.list()
				.slice(before)
				.find((t) => t.title.toLowerCase().includes("helper")),
		"the helper task",
		120_000,
	);
	const naming = await until(
		() =>
			offload.tasks
				.list()
				.slice(before)
				.find((t) => t.title.toLowerCase().includes("naming")),
		"the naming task",
		120_000,
	);
	for (const id of [naming.id, helper.id]) {
		const done = await settled(offload, id);
		check(done.status === "done", `${id} ${done.status}: ${done.error ?? ""}`);
	}
	const note = offload.scratchpad.read({ topic: "naming" }).find((e) => e.text.includes(name));
	check(note, "the naming task did not post the name");
	const file = path.join(cwd, "src", "median.js");
	check(fs.existsSync(file), "src/median.js missing");
	check(fs.readFileSync(file, "utf8").includes(name), `src/median.js does not use ${name}`);
	const received = offload.tasks.transcript(helper.id).some((e) => e.kind === "note" && e.text.includes(name));
	const read = offload.tasks.transcript(helper.id).some((e) => e.kind === "tool" && e.name === "scratchpad_read");
	return `${name} via ${received ? "delivery" : read ? "scratchpad_read" : "?"}`;
});

await step("subagent usage is counted in the main session", async () => {
	const usage = session.sessionManager.getEntries().filter((e) => e.type === "usage" && e.kind === "subagent");
	check(usage.length > 0, "no subagent usage entries");
	const cost = offload.tasks.list().reduce((sum, t) => sum + t.usage.cost, 0);
	return `${usage.length} records, ${formatCost(cost) || "$0"}`;
});

await step("tasks survive a restart and continue with context", async () => {
	const file = session.sessionManager.getSessionFile();
	check(file, "the main session has no file");
	await offload.tasks.shutdown();
	session.dispose();
	({ offload, session } = await open(SessionManager.open(file, sessionsDir)));
	const restored = offload.tasks.get(fixId);
	check(restored?.status === "done", `restored fix task is ${restored?.status}`);
	const worktreeTask = offload.tasks.list().find((t) => t.worktree);
	check(worktreeTask?.status === "done", `restored worktree task is ${worktreeTask?.status}`);
	const runsBefore = restored.runs;
	const testsBefore = fs.readFileSync(path.join(cwd, "test", "textstats.test.js"), "utf8");
	await offload.tasks.steer(fixId, "Now add a test for empty input to the test file, and make it pass.");
	await until(() => (offload.tasks.get(fixId)?.runs ?? 0) > runsBefore, "the continuation to start");
	const done = await settled(offload, fixId);
	check(done.status === "done", `continuation ${done.status}: ${done.error ?? ""}`);
	check(fs.readFileSync(path.join(cwd, "test", "textstats.test.js"), "utf8") !== testsBefore, "no test was added");
	check(testsPass(), "tests fail after the continuation");
	return `run ${done.runs}`;
});

await offload.tasks.shutdown();
session.dispose();

// --- summary ---------------------------------------------------------------------------------
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
for (const r of results) console.log(`${r.ok ? "✓" : "✗"} ${r.step}: ${r.note}`);
if (!failed.length) fs.rmSync(root, { recursive: true, force: true });
else console.log(`\nworkspace kept for inspection: ${root}`);
process.exit(failed.length ? 1 : 0);
