/**
 * Responsiveness check against real models: two use cases, with a timeline of who learned what
 * and when, and the tokens and cost of the main agent and each task. Needs keys in `.env`.
 *   case1: the user keeps sending new requirements while a task runs
 *   case2: a subagent watches a log while another works; how fast does the main agent hear of errors?
 *   case3: three tasks of different weight, one of which must ask the user: which model does each
 *          get, and does the question travel to the user and the answer back while everything runs?
 *   case4: one task must ask the user. Does it prepare the work before it waits, does it wait with
 *          `watch` alone in its step, and does the answer finish it in the same run?
 * Run: npm run test:live:audit -- case1|case2|case3|case4
 * Models: PI_OFFLOAD_MODEL (main agent), PI_OFFLOAD_SUBAGENT_MODEL, and for case3
 * PI_OFFLOAD_FAST_MODEL and PI_OFFLOAD_STRONG_MODEL.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { createOffload, type Offload, resolveModelSpec, type Task } from "../../src/index.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");
if (fs.existsSync(path.join(repoRoot, ".env"))) process.loadEnvFile(path.join(repoRoot, ".env"));
const which = process.argv[2] ?? "case1";
const mainSpec = process.env.PI_OFFLOAD_MODEL ?? "google/gemini-4-neon:high";
const subSpec = process.env.PI_OFFLOAD_SUBAGENT_MODEL ?? "anthropic/claude-sonnet-5-5:medium";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-offload-audit-")));
const cwd = path.join(root, "playground");
const agentDir = path.join(root, "agent");
fs.cpSync(path.join(repoRoot, "demo", "playground"), cwd, { recursive: true });
execFileSync("git", ["init", "-q", "-b", "main"], { cwd });
execFileSync("git", ["add", "-A"], { cwd });
execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@localhost", "commit", "-q", "-m", "init"], { cwd });
fs.mkdirSync(agentDir, { recursive: true });

const runtime = await ModelRuntime.create();
process.env.PI_CODING_AGENT_DIR = agentDir;
const find = (p: string, id: string) => runtime.getModel(p, id);
const main = resolveModelSpec(mainSpec, find);
const sub = resolveModelSpec(subSpec, find);

const t0 = Date.now();
const rel = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(6);
const timeline: { t: number; who: string; what: string }[] = [];
const log = (who: string, what: string) => {
	timeline.push({ t: Date.now() - t0, who, what });
	console.log(`${rel()}s  ${who.padEnd(8)} ${what.replace(/\s+/g, " ").slice(0, 230)}`);
};
const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content
					.filter((b) => b?.type === "text")
					.map((b) => b.text)
					.join("")
			: "";

const offload: Offload = createOffload({
	agentDir,
	model: sub.model,
	thinkingLevel: sub.thinkingLevel,
	configFiles: false,
	config:
		which === "case3"
			? {
					models: {
						fast: process.env.PI_OFFLOAD_FAST_MODEL ?? "anthropic/claude-haiku-5-5:low",
						strong: process.env.PI_OFFLOAD_STRONG_MODEL ?? "anthropic/claude-opus-5-5:high",
					},
				}
			: undefined,
});
const loader = new DefaultResourceLoader({
	cwd,
	agentDir,
	noExtensions: true,
	extensionFactories: [offload.extension],
});
await loader.reload();
const { session }: { session: AgentSession } = await createAgentSession({
	cwd,
	agentDir,
	modelRuntime: runtime,
	model: main.model,
	thinkingLevel: main.thinkingLevel ?? "low",
	resourceLoader: loader,
	sessionManager: SessionManager.create(cwd, path.join(root, "sessions")),
});
await session.bindExtensions({});

const mainStats = { turns: 0, tools: [] as string[], input: 0, output: 0, cacheRead: 0, cost: 0 };
session.subscribe((event) => {
	const e = event as unknown as { type: string; message?: Record<string, unknown> };
	if (e.type === "agent_start") log("main", "— run starts");
	if (e.type === "agent_settled") log("main", "— run settled");
	if (e.type !== "message_end" || !e.message) return;
	const m = e.message as { role: string; content?: unknown; customType?: string; usage?: Record<string, unknown> };
	if (m.role === "assistant") {
		mainStats.turns++;
		const u = m.usage as { input?: number; output?: number; cacheRead?: number; cost?: { total?: number } } | undefined;
		mainStats.input += u?.input ?? 0;
		mainStats.output += u?.output ?? 0;
		mainStats.cacheRead += u?.cacheRead ?? 0;
		mainStats.cost += u?.cost?.total ?? 0;
		for (const b of (m.content as { type: string; name?: string; arguments?: unknown; text?: string }[]) ?? []) {
			if (b.type === "toolCall") {
				mainStats.tools.push(b.name ?? "?");
				log("main", `TOOL ${b.name} ${JSON.stringify(b.arguments)}`);
			} else if (b.type === "text" && b.text?.trim()) log("main", `SAYS ${b.text}`);
		}
	} else if (m.role === "custom") log("main", `GOT [${m.customType}] ${textOf(m.content)}`);
});
for (const name of ["created", "started", "finished"] as const)
	offload.tasks.on(name, (t: Task) => log(t.id, `${name} (${t.status}) "${t.title}"`));
offload.tasks.on("steered", (t: Task, message: string, by: string) => log(t.id, `STEER by ${by}: ${message}`));
// One per model call of a subagent, logged before the tools that call asked for.
offload.tasks.on("usage", (t: Task) => log(t.id, "— model call"));
offload.tasks.on("transcript", (t: Task, entry) => {
	const e = entry as { kind: string; text?: string; name?: string; summary?: string };
	if (e.kind === "tool") log(t.id, `tool ${e.name} ${e.summary}`);
	else if (e.kind === "tool_result")
		log(t.id, `result ${e.name}${(e as { isError?: boolean }).isError ? " (error)" : ""}`);
	else if (e.kind === "note") log(t.id, `RECEIVED ${e.text}`);
	else if (e.kind === "assistant") log(t.id, `says ${e.text}`);
});
offload.scratchpad.on("entry", (entry, deliveredTo) =>
	log(
		"pad",
		`#${entry.seq} by ${entry.author.kind === "task" ? entry.author.id : entry.author.kind} → [${deliveredTo.join(",")}] ${entry.text}`,
	),
);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined | false, what: string, timeout = 300_000): Promise<T> {
	const end = Date.now() + timeout;
	while (Date.now() < end) {
		const v = fn();
		if (v) return v;
		await sleep(200);
	}
	throw new Error(`timed out waiting for ${what}`);
}
/** Like a UI: prompt when idle, steer the current run when the main agent is busy. */
function say(text: string): Promise<void> {
	log("USER", `${session.isStreaming ? "(main busy → steer) " : ""}${text}`);
	return session.prompt(text, session.isStreaming ? { streamingBehavior: "steer" } : undefined).catch((err: Error) => {
		log("USER", `PROMPT ERROR ${err.message}`);
	});
}
const idle = async () => {
	await until(() => !session.isStreaming, "main idle");
};
const allDone = async () => {
	await until(() => offload.tasks.active().length === 0, "tasks to finish");
	await offload.tasks.idle();
	await sleep(1500);
	await idle();
};

let child: ChildProcess | undefined;
try {
	if (which === "case1") {
		await say(
			"Add a function readingTime(text) to src/textstats.js that returns the reading time in minutes, with a test in test/textstats.test.js. " +
				"The subagent must first run `sleep 20` to simulate a slow build before it edits anything.",
		);
		const t1 = await until(() => offload.tasks.list()[0], "the first task");
		await until(
			() => offload.tasks.get(t1.id)?.status === "running" && offload.tasks.get(t1.id)!.toolCalls > 0,
			"t1 working",
		);
		await idle();
		// Three messages in quick succession: the 2nd and 3rd arrive while the main agent is busy.
		void say("Change of plan: readingTime must assume 250 words per minute and round up to whole minutes.");
		await sleep(2000);
		void say("Also export a constant WORDS_PER_MINUTE = 250 and use it.");
		await sleep(2000);
		void say("Unrelated quick question, answer yourself in one sentence: what is 17 * 23?");
		await sleep(500);
		await idle();
		await allDone();
		await say("One more change: rename readingTime to estimateReadingTime everywhere, including the test.");
		await idle();
		await allDone();
		const src = fs.readFileSync(path.join(cwd, "src", "textstats.js"), "utf8");
		const test = fs.readFileSync(path.join(cwd, "test", "textstats.test.js"), "utf8");
		console.log("\n--- checks");
		console.log(
			"estimateReadingTime in src:",
			src.includes("estimateReadingTime"),
			"| old name gone:",
			!/\breadingTime\b/.test(src),
		);
		console.log("WORDS_PER_MINUTE exported:", /export const WORDS_PER_MINUTE\s*=\s*250/.test(src));
		console.log("rounds up:", /Math\.ceil/.test(src));
		console.log("test uses new name:", test.includes("estimateReadingTime"));
	} else if (which === "case4") {
		await say(
			"Add a function formatAverage(text) to src/textstats.js that returns the average word length as a string with one decimal, plus a test. " +
				"Whether the decimal separator is a comma or a dot is my decision: the subagent must ask me and must not guess, but it should prepare everything else meanwhile.",
		);
		const questionAt = await until(
			() => timeline.find((e) => e.who === "pad" && /comma|separator/i.test(e.what)),
			"a task to ask its question",
		);
		const task = await until(() => offload.tasks.list()[0], "the task");
		// Answer once the task waits (or has finished), like a user who reads the question a bit later.
		await until(
			() =>
				timeline.some((e) => e.who === task.id && e.what === "tool watch a message") ||
				offload.tasks.get(task.id)?.status !== "running",
			"the task to wait or finish",
			180_000,
		);
		await sleep(3000);
		await idle();
		await say("Use a comma.");
		await allDone();
		await sleep(2000);
		await idle();

		// The task's steps: each "— model call" starts one, followed by the tools it asked for.
		const own = timeline.filter(
			(e) =>
				e.who === task.id && (e.what === "— model call" || e.what.startsWith("tool ") || e.what.startsWith("result ")),
		);
		const steps: { at: number; tools: string[] }[] = [];
		for (const e of own) {
			if (e.what === "— model call") steps.push({ at: e.t, tools: [] });
			else if (e.what.startsWith("tool ")) steps.at(-1)?.tools.push(e.what.slice(5));
		}
		console.log("\n--- steps of the asking task");
		for (const [i, s] of steps.entries()) {
			console.log(
				`${String(i + 1).padStart(2)}. ${(s.at / 1000).toFixed(1)}s  ${s.tools.join("  |  ") || "(no tool calls)"}`,
			);
		}
		// A wait next to other calls is refused by watch; the wait that counts is the last one.
		const waits = steps.filter((s) => s.tools.some((t) => t.startsWith("watch a message")));
		const waitStep = waits.at(-1);
		const refused = waits.filter((s) => s.tools.length > 1).length;
		const asked = steps.findIndex((s) => s.tools.some((t) => t.startsWith("ask_question")));
		const waited = waitStep ? steps.indexOf(waitStep) : -1;
		const prepared = steps
			.slice(asked + 1, waited < 0 ? undefined : waited)
			.flatMap((s) => s.tools.filter((t) => !t.startsWith("watch ")));
		const src = fs.readFileSync(path.join(cwd, "src/textstats.js"), "utf8");
		const final = offload.tasks.get(task.id)!;
		console.log("\n--- verdict");
		console.log(`waited with watch: ${waitStep ? "yes" : "no"}`);
		console.log(
			`the wait that counted was alone in its step: ${waitStep ? (waitStep.tools.length === 1 ? "yes" : "no") : "-"} · waits next to other calls, refused: ${refused}`,
		);
		console.log(
			`steps between asking and waiting: ${waited < 0 ? "-" : waited - asked - 1} (${prepared.join(", ") || "none"})`,
		);
		console.log(
			`code written before the answer: ${timeline.some((e) => e.who === task.id && e.t < (timeline.find((x) => x.what.startsWith("STEER"))?.t ?? Infinity) && /^tool (bash cat >|write|edit)/.test(e.what)) ? "yes" : "no"}`,
		);
		console.log(
			`question asked after ${(questionAt.t / 1000).toFixed(1)}s · runs ${final.runs} · turns ${final.turns} · status ${final.status}`,
		);
		console.log(`uses a comma: ${/["'],["']/.test(src)} · formatAverage exists: ${src.includes("formatAverage")}`);
	} else if (which === "case3") {
		fs.mkdirSync(path.join(cwd, "logs"));
		const logFile = path.join(cwd, "logs", "server.log");
		const script = `
			const fs = require("fs"); const f = ${JSON.stringify(logFile)}; let n = 0;
			const w = (l) => fs.appendFileSync(f, new Date().toISOString() + " " + l + "\\n");
			w("INFO server started on :3000");
			setInterval(() => { n++; w(n === 20 ? "ERROR disk quota exceeded on /var/data" : "INFO GET /stats 200 " + (10 + n) + "ms"); }, 2000);`;
		child = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
		void say(
			"Three things, all in the background at the same time: " +
				"(1) Watch logs/server.log for the next 60 seconds and tell me about every new ERROR line as it appears. " +
				"(2) `npm test` fails in this project. Find the root cause of every failing test and fix the code, not the tests; this is tricky, be thorough. " +
				"(3) Add a function formatAverage(text) to src/textstats.js that returns the average word length as a string with one decimal. " +
				"Whether the decimal separator is a comma or a dot is my decision: the subagent must ask me and must not guess, but it should prepare everything else meanwhile.",
		);
		// Answer the question once the task has asked it and the main agent has passed it on.
		const questionAt = await until(
			() => timeline.find((e) => e.who === "pad" && /comma|separator/i.test(e.what)),
			"a task to ask its question",
		);
		const asked = await until(
			() =>
				timeline.find(
					(e) => e.t > questionAt.t && e.who === "main" && e.what.startsWith("SAYS") && /comma|separator/i.test(e.what),
				),
			"the main agent to pass the question on",
		);
		await idle();
		await say("Use a comma as the decimal separator.");
		await allDone();
		await sleep(3000);
		await idle();
		const src = fs.readFileSync(path.join(cwd, "src/textstats.js"), "utf8");
		const answered = timeline.find((e) => e.what.startsWith("STEER") && /comma/i.test(e.what));
		console.log("\n--- routing");
		for (const t of offload.tasks.list()) console.log(`${t.id} "${t.title}" → ${t.modelLabel}`);
		const usedTool = timeline.some((e) => e.what.startsWith("tool ask_question"));
		console.log("question asked with ask_question:", usedTool);
		console.log("\n--- question");
		console.log(
			`asked by the task at ${(questionAt.t / 1000).toFixed(1)}s · passed to the user at ${(asked.t / 1000).toFixed(1)}s · answer reached the task at ${answered ? (answered.t / 1000).toFixed(1) : "never"}s`,
		);
		console.log("formatAverage exists:", src.includes("formatAverage"), "| uses a comma:", /["'],["']/.test(src));
		try {
			execFileSync("npm", ["test"], { cwd, stdio: "pipe" });
			console.log("npm test: passes");
		} catch (err) {
			console.log("npm test: FAILS", String((err as { stdout?: Buffer }).stdout ?? "").slice(-400));
		}
	} else {
		// A "terminal": a dev server writing to a log. Errors at +35 s and +75 s.
		fs.mkdirSync(path.join(cwd, "logs"));
		const logFile = path.join(cwd, "logs", "server.log");
		const script = `
			const fs = require("fs"); const f = ${JSON.stringify(logFile)}; let n = 0;
			const w = (l) => fs.appendFileSync(f, new Date().toISOString() + " " + l + "\\n");
			w("INFO server started on :3000");
			setInterval(() => {
				n++;
				if (n === 17) w("ERROR TypeError: Cannot read properties of undefined (reading 'split') at sentenceCount (src/textstats.js)");
				else if (n === 37) w("ERROR payment gateway timeout after 30000ms in checkout()");
				else w("INFO GET /stats 200 " + (10 + n) + "ms");
			}, 2000);`;
		child = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
		const serverStart = Date.now();
		const errAt = [serverStart + 17 * 2000, serverStart + 37 * 2000];
		setTimeout(() => log("LOG", "ERROR #1 written (TypeError in sentenceCount)"), 17 * 2000);
		setTimeout(() => log("LOG", "ERROR #2 written (payment gateway timeout)"), 37 * 2000);
		await say(
			"A dev server is running and writes to logs/server.log. Start two background tasks at once: " +
				"'watcher' monitors logs/server.log for the next 100 seconds (check for new lines every 5 seconds) and tells us about every new ERROR line as soon as it appears. " +
				"'docs' writes docs/API.md documenting every exported function of src/textstats.js with an example each; it must first run `sleep 60` to simulate a slow doc build. " +
				"I want to know about errors right away, not when the watcher is done.",
		);
		await idle();
		// Between the two errors the watcher waits. Does a message reach it there, and how fast?
		setTimeout(
			() => {
				const watcher = offload.tasks.list().find((t) => /watch/i.test(t.title));
				if (watcher?.status !== "running") return;
				void offload.tasks
					.steer(watcher.id, "Note from the user: lines with 'GET /stats' are normal, never report them.", "user")
					.catch(() => {});
			},
			Math.max(0, serverStart + 52_000 - Date.now()),
		);
		// Report when the main agent's context first contains each error.
		const mentions = (needle: string) =>
			timeline.find(
				(e) => e.who === "main" && (e.what.startsWith("SAYS") || e.what.startsWith("GOT")) && e.what.includes(needle),
			);
		await allDone();
		await sleep(3000);
		await idle();
		const steerAt = timeline.find((e) => e.what.startsWith("STEER by user"));
		const ofWatcher = timeline.filter((e) => e.who === steerAt?.who && e.what.startsWith("tool "));
		const reaction = steerAt && ofWatcher.find((e) => e.t > steerAt.t);
		console.log("\n--- watcher");
		console.log(`tools: ${ofWatcher.map((e) => e.what.split(" ")[1]).join(", ")}`);
		console.log(
			`a message to the waiting watcher: ${steerAt && reaction ? `next step after ${((reaction.t - steerAt.t) / 1000).toFixed(1)}s (${reaction.what.slice(0, 80)})` : "not measured"}`,
		);
		console.log("\n--- latencies (seconds after each ERROR line was written)");
		const needles = ["sentenceCount", "payment"];
		needles.forEach((needle, i) => {
			const at = errAt[i]! - t0;
			const first = (pred: (e: (typeof timeline)[number]) => boolean) => {
				const e = timeline.find((x) => x.t >= at && pred(x) && x.what.toLowerCase().includes(needle.toLowerCase()));
				return e ? `${((e.t - at) / 1000).toFixed(1)}s` : "never";
			};
			console.log(
				`ERROR "${needle}": scratchpad ${first((e) => e.who === "pad")} · other task ${first((e) => e.what.startsWith("RECEIVED"))} · main agent told ${first((e) => e.who === "main" && e.what.startsWith("GOT"))} · main agent tells user ${first((e) => e.who === "main" && e.what.startsWith("SAYS"))}`,
			);
		});
		void mentions;
	}
	console.log("\n--- main agent");
	console.log(`turns ${mainStats.turns} · tools ${mainStats.tools.join(", ")}`);
	console.log(
		`tokens in ${mainStats.input} · cache read ${mainStats.cacheRead} · out ${mainStats.output} · $${mainStats.cost.toFixed(4)}`,
	);
	console.log("--- tasks");
	for (const t of offload.tasks.list())
		console.log(
			`${t.id} "${t.title}" ${t.status} · runs ${t.runs} · turns ${t.turns} · tools ${t.toolCalls} · in ${t.usage.input} out ${t.usage.output} · $${t.usage.cost.toFixed(4)} · ${Math.round(((t.endedAt ?? Date.now()) - (t.startedAt ?? Date.now())) / 1000)}s`,
		);
} finally {
	child?.kill();
	await offload.tasks.shutdown();
	session.dispose();
	fs.writeFileSync(path.join(root, `${which}-timeline.json`), JSON.stringify(timeline, null, 1));
	console.log(`workspace and timeline: ${root}`);
	process.exit(0);
}
