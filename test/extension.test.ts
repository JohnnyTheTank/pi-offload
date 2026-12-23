/**
 * The extension end to end through a real pi SDK session: the tools as the main agent calls
 * them, the slash commands, agent definitions, git worktree isolation, batched results, the
 * delegation prompt and the events on pi.events. A faux provider plays both agents:
 * the main agent runs `CALL <tool> <json>` prompts literally and echoes tool results back.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	type Context,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOffload, OFFLOAD_EVENTS, type Offload } from "../src/index.ts";

const WAIT = { timeout: 20_000, interval: 25 };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b?.type === "text")
		.map((b) => b.text)
		.join("");
}
const systemText = (c: Context) =>
	`${c.systemPrompt ?? ""}\n${JSON.stringify(c.messages.filter((m) => m.role === "system"))}`;
function declaredTools(c: Context): string[] {
	const names = new Set((c.tools ?? []).map((t) => t.name));
	for (const m of c.messages) {
		if (m.role !== "system") continue;
		for (const t of m.toolsAdded ?? []) names.add(t.name);
		for (const t of m.toolsRemoved ?? []) names.delete(t.name);
	}
	return [...names];
}

describe("pi-offload extension", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let runtime: ModelRuntime;
	let offload: Offload;
	let main: AgentSession;
	let mainSystem: string[];
	let subTools: Record<string, string[]>;
	let subSystem: string[];
	let events: { name: string; id: string }[];
	let release: () => void;
	let gate: Promise<void>;
	let release2: () => void;
	let gate2: Promise<void>;
	/** The main agent's answer to a `HOLD` prompt waits for this. */
	let releaseMain: () => void;
	let mainGate: Promise<void>;
	let mainHolding: boolean;
	/** Presses Esc as pi's TUI does (clear the queue, abort) right after the main agent's next turn. */
	let escAfterTurn: boolean;
	/** Builds `offload` and `main` again, e.g. with other options. */
	let build: (extra?: Parameters<typeof createOffload>[0]) => Promise<void>;
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(async () => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-offload-ext-")));
		repo = path.join(root, "repo");
		agentDir = path.join(root, "agent");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "agents", "docs.md"),
			"---\ndescription: Writes documentation\ntools: read, write\n---\nYou write docs.",
		);
		fs.writeFileSync(
			path.join(agentDir, "agents", "nobash.md"),
			"---\ndescription: No shell\ndisallowed_tools: bash\n---\nYou read.",
		);
		fs.writeFileSync(
			path.join(agentDir, "agents", "watch.md"),
			"---\ndescription: Watches things\ntier: fast\n---\nYou watch.",
		);
		fs.writeFileSync(
			path.join(agentDir, "agents", "pinned.md"),
			"---\ndescription: Has its own model\nmodel: faux/brain:medium\n---\nYou are pinned.",
		);
		fs.mkdirSync(repo);
		git(repo, "init", "-q", "-b", "main");
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "init");

		mainSystem = [];
		subTools = {};
		subSystem = [];
		events = [];
		gate = new Promise<void>((r) => (release = r));
		gate2 = new Promise<void>((r) => (release2 = r));
		mainGate = new Promise<void>((r) => (releaseMain = r));
		mainHolding = false;
		escAfterTurn = false;

		const faux = fauxProvider({ provider: "faux", models: [{ id: "brain" }, { id: "small" }] });
		const brain: FauxResponseFactory = async (context, options) => {
			const system = systemText(context);
			const last = context.messages.at(-1);
			if (system.includes("You are a background subagent")) {
				const firstUser = textOf(context.messages.find((m) => m.role === "user")?.content);
				const results = context.messages.filter((m) => m.role === "toolResult");
				subTools[firstUser] ??= declaredTools(context);
				subSystem.push(system);
				if (firstUser.includes("WRITE") && results.length === 0) {
					return fauxAssistantMessage([fauxToolCall("write", { path: "b.txt", content: "b\n" })]);
				}
				if (firstUser.includes("ASKWAIT") && results.length === 1) {
					// ASKWAITPAR first tries to wait next to another call, as models sometimes do.
					return fauxAssistantMessage(
						firstUser.includes("ASKWAITPAR")
							? [fauxToolCall("read", { path: "a.txt" }), fauxToolCall("watch", { timeout: 60 })]
							: [fauxToolCall("watch", { timeout: 60 })],
					);
				}
				if (firstUser.includes("ASKWAITPAR") && results.length === 3) {
					return fauxAssistantMessage([fauxToolCall("watch", { timeout: 60 })]);
				}
				if (firstUser.includes("ASK") && results.length === 0) {
					return fauxAssistantMessage([
						fauxToolCall("ask_question", {
							question: "Tabs or spaces?",
							...(firstUser.includes("ASKPEER") ? { to: ["t9"] } : {}),
						}),
					]);
				}
				if (
					firstUser.includes("TAILLOG") &&
					(!results.length || textOf(results.at(-1)?.content).startsWith("Stopped watching"))
				) {
					return fauxAssistantMessage([fauxToolCall("watch", { file: "app.log", pattern: "ERROR", timeout: 60 })]);
				}
				if (firstUser.includes("WATCH") && results.length === 0) {
					return fauxAssistantMessage([
						fauxToolCall("scratchpad_write", { text: "ERROR seen in the log", to: ["main"] }),
					]);
				}
				if (
					!firstUser.includes("ASKWAIT") &&
					/SLOW|WATCH|ASK/.test(firstUser) &&
					results.length === (/WATCH|ASK/.test(firstUser) ? 1 : 0)
				) {
					await new Promise<void>((resolve, reject) => {
						(firstUser.includes("SLOW2") ? gate2 : gate).then(resolve);
						options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					});
				}
				const firstTurn = !context.messages.some((m) => m.role === "assistant");
				if (firstUser.includes("LONG") && firstTurn) return fauxAssistantMessage(`${"x".repeat(1490)} THE END`);
				return fauxAssistantMessage(`done: ${textOf(last?.content).slice(0, 60)}`);
			}
			mainSystem.push(system);
			if (last?.role === "toolResult") return fauxAssistantMessage(`TOOL ${textOf(last.content)}`);
			const text = textOf(last?.content);
			if (text.startsWith("HOLD")) {
				mainHolding = true;
				await mainGate;
			}
			const call = text.match(/^CALL (\w+) (.*)$/s);
			if (call) return fauxAssistantMessage([fauxToolCall(call[1]!, JSON.parse(call[2]!))]);
			return fauxAssistantMessage("ok");
		};
		faux.setResponses(Array.from({ length: 200 }, () => brain));
		runtime = await ModelRuntime.create({
			authPath: path.join(root, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		});
		runtime.registerNativeProvider(faux.provider);

		build = async (extra = {}) => {
			offload = createOffload({
				agentDir,
				configFiles: false,
				config: { resultMaxChars: 2000, models: { fast: "faux/small:low" } },
				resultBatchMs: 300,
				subagent: { agentDir, contextFiles: false, skills: false },
				workspace: undefined,
				...extra,
			});
			const listener = (pi: ExtensionAPI) => {
				pi.on("turn_end", () => {
					if (!escAfterTurn) return;
					escAfterTurn = false;
					main.clearQueue();
					void main.abort();
				});
				for (const name of Object.values(OFFLOAD_EVENTS)) {
					pi.events.on(name, (data) => {
						const d = data as { id?: string; task?: string | { id: string } };
						const id = d.id ?? (typeof d.task === "string" ? d.task : d.task?.id) ?? "?";
						events.push({ name, id });
					});
				}
			};
			const loader = new DefaultResourceLoader({
				cwd: repo,
				agentDir,
				noExtensions: true,
				noSkills: true,
				noContextFiles: true,
				extensionFactories: [offload.extension, listener],
			});
			await loader.reload();
			({ session: main } = await createAgentSession({
				cwd: repo,
				agentDir,
				modelRuntime: runtime,
				model: faux.getModel("brain"),
				thinkingLevel: "off",
				resourceLoader: loader,
				sessionManager: SessionManager.inMemory(repo),
			}));
			await main.bindExtensions({});
		};
		await build();
	});

	afterEach(async () => {
		release();
		release2();
		releaseMain();
		await offload.tasks.shutdown();
		main.dispose();
		fs.rmSync(root, { recursive: true, force: true });
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	});

	const call = async (tool: string, args: Record<string, unknown>) => {
		await main.prompt(`CALL ${tool} ${JSON.stringify(args)}`);
		return main.getLastAssistantText() ?? "";
	};
	const results = () =>
		main.messages
			.filter((m) => (m as { customType?: string }).customType === "offload-result")
			.map((m) => textOf((m as { content: unknown }).content));
	const reports = () =>
		main.messages
			.filter((m) => (m as { customType?: string }).customType === "offload-scratchpad")
			.map((m) => textOf((m as { content: unknown }).content));
	const done = (id: string) => vi.waitFor(() => expect(offload.tasks.get(id)?.status).toBe("done"), WAIT);

	it("adds the delegation rules and custom agents to the main prompt", async () => {
		await main.prompt("hello");
		expect(mainSystem[0]).toContain("Background subagents (pi-offload)");
		expect(mainSystem[0]).toContain("- docs: Writes documentation (tools: read, write)");
	});

	it("sends the same system prompt whatever the tasks are doing", async () => {
		await main.prompt("hello");
		await call("delegate", { title: "Slow", task: "SLOW work" });
		await vi.waitFor(() => expect(offload.tasks.get("t1")?.status).toBe("running"), WAIT);
		await main.prompt("how is it going?");
		release();
		await done("t1");
		await vi.waitFor(() => expect(results()).toHaveLength(1), WAIT);
		await vi.waitFor(() => expect(main.isStreaming).toBe(false), WAIT);
		await main.prompt("thanks");
		expect(mainSystem.length).toBeGreaterThanOrEqual(5);
		// One text for all runs: the provider's prompt cache stays valid.
		expect(new Set(mainSystem).size).toBe(1);
		expect(mainSystem[0]).toContain("<background-subagents>");
		expect(mainSystem[0]).not.toContain("Background tasks right now");
	});

	it("wakes the main agent when a running task reports to it", async () => {
		await call("delegate", { title: "Watch", task: "WATCH the log" });
		await vi.waitFor(() => expect(reports()).toHaveLength(1), WAIT);
		expect(reports()[0]).toContain('t1 "Watch" → main: ERROR seen in the log');
		// The main agent took a turn for it while the task goes on.
		await vi.waitFor(() => expect(main.getLastAssistantText()).toBe("ok"), WAIT);
		expect(offload.tasks.get("t1")?.status).toBe("running");
		const toolResult = offload.tasks.transcript("t1").find((e) => e.kind === "tool_result");
		expect(toolResult).toMatchObject({ text: "#1 saved; delivered to main." });
		expect(offload.scratchpad.unread("main")).toEqual([]);

		release();
		await done("t1");
		await vi.waitFor(() => expect(results()).toHaveLength(1), WAIT);
		await vi.waitFor(() => expect(main.isStreaming).toBe(false), WAIT);
		// Told once: no second copy with the result or at the next prompt.
		await main.prompt("thanks");
		expect(reports()).toHaveLength(1);
	});

	it("hands over what finished while the main agent works as one message", async () => {
		await call("delegate", { title: "One", task: "SLOW one" });
		await call("delegate", { title: "Two", task: "SLOW2 two" });
		const holding = main.prompt("HOLD on");
		await vi.waitFor(() => expect(mainHolding).toBe(true), WAIT);
		release();
		await done("t1");
		await new Promise((resolve) => setTimeout(resolve, 450)); // past the batch window
		release2();
		await done("t2");
		await new Promise((resolve) => setTimeout(resolve, 450));
		expect(results()).toHaveLength(0);
		releaseMain();
		await holding;
		await vi.waitFor(() => expect(results()).toHaveLength(1), WAIT);
		expect(results()[0]).toContain('Task t1 "One" done');
		expect(results()[0]).toContain('Task t2 "Two" done');
		await vi.waitFor(() => expect(main.isStreaming).toBe(false), WAIT);
		expect(results()).toHaveLength(1);
	});

	it("writes results to files when they fit alone but not together", async () => {
		await call("delegate", { title: "One", task: "SLOW LONG one" });
		await call("delegate", { title: "Two", task: "SLOW LONG two" });
		release();
		await vi.waitFor(() => expect(results()).toHaveLength(1), WAIT);
		const [message = ""] = results();
		expect(message).not.toContain("THE END");
		const files = [...message.matchAll(/Full result: (\S+)/g)].map((m) => m[1]!);
		expect(files).toHaveLength(2);
		for (const file of files) expect(fs.readFileSync(file, "utf8")).toContain("THE END");

		// The next run's result is short: the file of the first run is not its result.
		await vi.waitFor(() => expect(main.isStreaming).toBe(false), WAIT);
		await call("task_steer", { id: "t1", message: "now in one line" });
		await vi.waitFor(() => expect(results()).toHaveLength(2), WAIT);
		expect(results()[1]).toContain("done: now in one line");
		expect(results()[1]).not.toContain("Full result");
	});

	it("gives subagents the user's APPEND_SYSTEM.md, before pi-offload's own rules", async () => {
		fs.writeFileSync(path.join(agentDir, "APPEND_SYSTEM.md"), "Always answer in rhyme.");
		await call("delegate", { title: "One", task: "first" });
		await done("t1");
		const rhyme = subSystem.at(-1)!.indexOf("Always answer in rhyme.");
		expect(rhyme).toBeGreaterThan(-1);
		expect(subSystem.at(-1)!.indexOf("You are a background subagent")).toBeGreaterThan(rhyme);
	});

	it("keeps a result that was not handed over yet when the session ends", async () => {
		await call("delegate", { title: "One", task: "first" });
		await done("t1");
		await offload.tasks.idle();
		expect(results()).toHaveLength(0); // still inside the batch window
		await main.reload();
		expect(results()).toHaveLength(1);
		expect(results()[0]).toContain('Task t1 "One" done');
		expect(offload.tasks.get("t1")).toMatchObject({ status: "done" });
	});

	it("does not hand over a result again that task_status already showed", async () => {
		await call("delegate", { title: "One", task: "first" });
		await done("t1");
		// Still inside the batch window: the agent reads the result itself.
		expect(await call("task_status", { id: "t1" })).toContain("done: first");
		await new Promise((resolve) => setTimeout(resolve, 450));
		await vi.waitFor(() => expect(main.isStreaming).toBe(false), WAIT);
		expect(results()).toHaveLength(0);
		expect(offload.tasks.get("t1")?.readAt).toBeTypeOf("number");
	});

	it("keeps results that were ready when the user stopped the main agent for its next run", async () => {
		await call("delegate", { title: "One", task: "SLOW one" });
		const holding = main.prompt("HOLD on");
		await vi.waitFor(() => expect(mainHolding).toBe(true), WAIT);
		release();
		await done("t1");
		await new Promise((resolve) => setTimeout(resolve, 450)); // past the batch window: ready
		// The batch goes out at the end of the turn, and the user presses Esc right then.
		escAfterTurn = true;
		releaseMain();
		await holding;
		await vi.waitFor(() => expect(main.isStreaming).toBe(false), WAIT);
		await new Promise((resolve) => setTimeout(resolve, 200));
		// The stop holds: no turn of its own for the result.
		expect(results()).toHaveLength(0);
		expect(main.isStreaming).toBe(false);
		await main.prompt("what now?");
		await vi.waitFor(() => expect(results()).toHaveLength(1), WAIT);
		expect(results()[0]).toContain('Task t1 "One" done');
	});

	it("in print mode, ends the main run only after the tasks, with their results", async () => {
		await offload.tasks.shutdown();
		main.dispose();
		await build({ waitForTasks: true });
		const prompt = main.prompt('CALL delegate {"title":"Slow","task":"SLOW work"}');
		await vi.waitFor(() => expect(offload.tasks.get("t1")?.status).toBe("running"), WAIT);
		let ended = false;
		void prompt.then(() => (ended = true));
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(ended).toBe(false);
		release();
		await prompt;
		expect(results()).toHaveLength(1);
		expect(results()[0]).toContain('Task t1 "Slow" done');
		// The main agent answered the result before the run ended.
		expect(main.messages.at(-1)?.role).toBe("assistant");
		expect(offload.tasks.get("t1")?.readAt).toBeTypeOf("number");
	});

	it("tells the main agent about a task that seems stuck, which keeps running", async () => {
		await call("delegate", { title: "Slow", task: "SLOW work" });
		await vi.waitFor(() => expect(offload.tasks.get("t1")?.status).toBe("running"), WAIT);
		offload.tasks.emit("stalled", offload.tasks.get("t1")!, "no progress for 10 min");
		const notes = () =>
			main.messages
				.filter((m) => (m as { customType?: string }).customType === "offload-note")
				.map((m) => textOf((m as { content: unknown }).content));
		await vi.waitFor(() => expect(notes().join()).toContain('t1 "Slow": no progress for 10 min'), WAIT);
		await vi.waitFor(() => expect(main.getLastAssistantText()).toBe("ok"), WAIT);
		expect(offload.tasks.get("t1")?.status).toBe("running");
		expect(events.some((e) => e.name === "offload:stalled" && e.id === "t1")).toBe(true);
	});

	it("routes a task to the model of its tier", async () => {
		const model = (id: string) => offload.tasks.get(id)?.modelLabel;
		expect(await call("delegate", { title: "Watch", task: "x", tier: "fast" })).toContain(
			"Task t1 started on faux/small:low",
		);
		// A tier without a model of its own: the default model, thinking more.
		await call("delegate", { title: "Debug", task: "x", tier: "strong" });
		expect(model("t2")).toBe("faux/brain:high");
		await call("delegate", { title: "Normal", task: "x" });
		expect(model("t3")).toBe("faux/brain:off");
		// An agent file can set the tier, and the call can still change it.
		await call("delegate", { title: "A", task: "x", agent: "watch" });
		expect(model("t4")).toBe("faux/small:low");
		await call("delegate", { title: "B", task: "x", agent: "watch", tier: "standard" });
		expect(model("t5")).toBe("faux/brain:off");
		// A model pinned by the agent file or named in the call wins over the tier.
		await call("delegate", { title: "C", task: "x", agent: "pinned", tier: "fast" });
		expect(model("t6")).toBe("faux/brain:medium");
		await call("delegate", { title: "D", task: "x", tier: "fast", model: "faux/brain:minimal" });
		expect(model("t7")).toBe("faux/brain:minimal");
		// The main agent is told what each tier runs on.
		expect(mainSystem.at(-1)).toContain("- fast: faux/small:low");
		expect(mainSystem.at(-1)).toContain("- strong: faux/brain:high");
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			await main.prompt("/offload doctor");
			expect(log.mock.calls.map((c) => String(c[0])).join("\n")).toContain("tier fast: faux/small:low");
		} finally {
			log.mockRestore();
		}
	});

	it("passes a task's question to the main agent and the answer back, without stopping the task", async () => {
		await call("delegate", { title: "Format", task: "ASK and format" });
		await vi.waitFor(() => expect(reports()).toHaveLength(1), WAIT);
		expect(reports()[0]).toContain('t1 "Format" → main (question): Tabs or spaces?');
		expect(reports()[0]).toContain("Answer a question with task_steer");
		const task = offload.tasks.get("t1")!;
		expect(task.status).toBe("running");
		expect(task.question).toMatchObject({ text: "Tabs or spaces?", to: ["main"] });
		await vi.waitFor(() => expect(main.isStreaming).toBe(false), WAIT);
		expect(await call("task_status", {})).toContain("asks: Tabs or spaces?");
		expect(await call("task_steer", { id: "t1", message: "tabs" })).toContain("sent to the running subagent");
		expect(task.question).toBeUndefined();
		release();
		await done("t1");
		await vi.waitFor(() => expect(results()).toHaveLength(1), WAIT);
		expect(results()[0]).not.toContain("Open question");
	});

	it("a task that has only the answer left waits for it in watch, without finishing", async () => {
		const task = () => offload.tasks.get("t1")!;
		await call("delegate", { title: "Format", task: "ASKWAIT and format" });
		await vi.waitFor(() => expect(task().toolCalls).toBe(2), WAIT);
		await vi.waitFor(() => expect(reports()).toHaveLength(1), WAIT);
		await vi.waitFor(() => expect(main.isStreaming).toBe(false), WAIT);
		// It waits: no model calls, still running, the question open.
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(task()).toMatchObject({ status: "running", turns: 2, question: { text: "Tabs or spaces?" } });
		expect(await call("task_steer", { id: "t1", message: "tabs" })).toContain("sent to the running subagent");
		await done("t1");
		// The answer ended the wait inside the same run: no continuation was needed.
		expect(task()).toMatchObject({ runs: 1, turns: 3, question: undefined });
		const waited = offload.tasks
			.transcript("t1")
			.filter((e) => e.kind === "tool_result")
			.at(-1);
		expect(waited).toMatchObject({
			name: "watch",
			text: expect.stringMatching(/^A message from the dispatcher arrived/),
		});
		await vi.waitFor(() => expect(results()).toHaveLength(1), WAIT);
		expect(results()[0]).toContain("done: tabs");
	});

	it("a wait for the answer next to other calls returns at once; the task waits after seeing their results", async () => {
		const task = () => offload.tasks.get("t1")!;
		await call("delegate", { title: "Format", task: "ASKWAITPAR and format" });
		await vi.waitFor(() => expect(task().toolCalls).toBe(4), WAIT);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(task()).toMatchObject({ status: "running", turns: 3 });
		const results = offload.tasks.transcript("t1").filter((e) => e.kind === "tool_result");
		// pi runs a step's calls side by side: the refused wait is back before the read.
		expect(results.map((e) => e.name).sort()).toEqual(["ask_question", "read", "watch"]);
		expect(results.find((e) => e.name === "watch")).toMatchObject({
			text: expect.stringMatching(/^Not waiting: .* same step as read/),
		});
		await vi.waitFor(() => expect(main.isStreaming).toBe(false), WAIT);
		await call("task_steer", { id: "t1", message: "tabs" });
		await done("t1");
		expect(task()).toMatchObject({ runs: 1, turns: 4 });
	});

	it("reports a question that is still open at the end, and an answer continues the task", async () => {
		release();
		await call("delegate", { title: "Format", task: "ASK and format" });
		await done("t1");
		await vi.waitFor(() => expect(results()).toHaveLength(1), WAIT);
		expect(results()[0]).toContain("Open question from this task (#1, to main): Tabs or spaces?");
		await vi.waitFor(() => expect(main.isStreaming).toBe(false), WAIT);
		expect(await call("task_steer", { id: "t1", message: "tabs" })).toContain("the task continues");
		await vi.waitFor(() => expect(offload.tasks.get("t1")?.runs).toBe(2), WAIT);
		await done("t1");
		expect(offload.tasks.get("t1")?.question).toBeUndefined();
	});

	it("continues a finished task when its question to another task is answered on the scratchpad", async () => {
		release();
		await call("delegate", { title: "Format", task: "ASKPEER and format" });
		await done("t1");
		const task = offload.tasks.get("t1")!;
		expect(task.question).toMatchObject({ to: ["t9"] });
		const asked = offload.tasks.transcript("t1").find((e) => e.kind === "tool_result");
		expect(asked).toMatchObject({ text: expect.stringContaining("Question #1 sent to t9 (not running right now") });
		// Not for this task: nothing happens.
		offload.scratchpad.write({ kind: "user" }, { text: "unrelated" });
		expect(task.runs).toBe(1);
		offload.scratchpad.write({ kind: "main" }, { text: "Use tabs", to: ["t1"] });
		await vi.waitFor(() => expect(task.runs).toBe(2), WAIT);
		await done("t1");
		expect(task.question).toBeUndefined();
		expect(task.steers.at(-1)).toContain("Your question (#1) was answered in scratchpad entry #3 from main agent");
		const notes = offload.tasks.transcript("t1").filter((e) => e.kind === "note");
		expect(notes.map((e) => e.text).join("\n")).toContain("Use tabs");
		// One continuation per question.
		offload.scratchpad.write({ kind: "main" }, { text: "And 4 wide", to: ["t1"] });
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(task.runs).toBe(2);
	});

	it("an answer that comes during the final report continues the task, which reports once", async () => {
		await call("delegate", { title: "Format", task: "ASKPEER and format" });
		const task = offload.tasks.get("t1")!;
		await vi.waitFor(() => expect(task.question).toBeDefined(), WAIT);
		await vi.waitFor(() => expect(task.turns).toBe(1), WAIT);
		await new Promise((resolve) => setTimeout(resolve, 100)); // it is now writing its report
		offload.scratchpad.write({ kind: "main" }, { text: "Use tabs", to: ["t1"] });
		release();
		await vi.waitFor(() => expect(task.runs).toBe(2), WAIT);
		await done("t1");
		await vi.waitFor(() => expect(results()).toHaveLength(1), WAIT);
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(results()).toHaveLength(1);
	});

	it("a task that waits in watch uses no model calls, hears messages at once and gets the line", async () => {
		const task = () => offload.tasks.get("t1")!;
		const outputs = () =>
			offload.tasks
				.transcript("t1")
				.filter((e) => e.kind === "tool_result")
				.map((e) => (e as { text: string }).text);
		await call("delegate", { title: "Tail", task: "TAILLOG", tier: "fast" });
		await vi.waitFor(() => expect(task().toolCalls).toBe(1), WAIT);
		// Lines that do not match, and a note between tasks for everyone, do not end the wait.
		fs.appendFileSync(path.join(task().cwd, "app.log"), "INFO fine\n");
		const { entry } = offload.scratchpad.write(
			{ kind: "task", id: "t7", title: "Other" },
			{ text: "fyi: editing a.txt" },
		);
		offload.scratchpad.markSeen("main", entry.seq); // keep it out of the main agent's next turn
		await new Promise((resolve) => setTimeout(resolve, 700));
		expect(task()).toMatchObject({ status: "running", turns: 1, toolCalls: 1 });

		// A steer ends the wait at once; the task reads it and watches again.
		expect(await call("task_steer", { id: "t1", message: "also report WARN" })).toContain(
			"sent to the running subagent",
		);
		await vi.waitFor(() => expect(task().toolCalls).toBe(2), WAIT);
		expect(outputs()[0]).toMatch(/^Stopped watching app.log after \d+s: a message from the dispatcher arrived/);
		// So does a scratchpad entry addressed to it.
		offload.scratchpad.write({ kind: "user" }, { text: "the server restarts at noon", to: ["t1"] });
		await vi.waitFor(() => expect(task().toolCalls).toBe(3), WAIT);
		expect(outputs()[1]).toContain("a scratchpad entry for you arrived");
		await new Promise((resolve) => setTimeout(resolve, 400));
		expect(task().turns).toBe(3);

		fs.appendFileSync(path.join(task().cwd, "app.log"), "ERROR disk full\n");
		await done("t1");
		expect(outputs()[2]).toContain("1 new matching line in app.log");
		expect(outputs()[2]).toContain("ERROR disk full");
		expect(task().turns).toBe(4);
	});

	it("delegates with an agent definition and restricts its tools", async () => {
		expect(await call("delegate", { title: "Docs", task: "write the docs", agent: "docs" })).toMatch(
			/^TOOL Task t1 started with agent docs/,
		);
		await done("t1");
		expect(subTools["write the docs"]?.sort()).toEqual([
			"ask_question",
			"read",
			"scratchpad_read",
			"scratchpad_write",
			"watch",
			"write",
		]);
		expect(await call("delegate", { title: "x", task: "y", agent: "nope" })).toContain('Unknown agent "nope"');

		await call("delegate", { title: "No bash", task: "look around", agent: "NoBash" });
		await done("t2");
		expect(subTools["look around"]).toContain("read");
		expect(subTools["look around"]).not.toContain("bash");
	});

	it("reports results in one batched message and emits events", async () => {
		await call("delegate", { title: "One", task: "first" });
		await call("delegate", { title: "Two", task: "second" });
		await vi.waitFor(() => expect(results().length).toBeGreaterThan(0), WAIT);
		await vi.waitFor(() => expect(results().join("\n")).toContain('Task t2 "Two" done'), WAIT);
		expect(results()).toHaveLength(1);
		expect(results()[0]).toContain('Task t1 "One" done');
		const names = events.filter((e) => e.id === "t1").map((e) => e.name);
		expect(names).toEqual(expect.arrayContaining(["offload:created", "offload:started", "offload:finished"]));
	});

	it("checks a task with its verify command and reports the outcome", async () => {
		const reply = await call("delegate", { title: "Checked", task: "write it", verify: "test -f nothing-here.txt" });
		expect(reply).toContain("pi-offload checks it with `test -f nothing-here.txt` when it finishes.");
		await vi.waitFor(() => expect(results().join("\n")).toContain('Task t1 "Checked" done'), 20_000);
		expect(results().join("\n")).toContain(
			"Verify `test -f nothing-here.txt` (run by pi-offload): failed (exit 1) after 1 fix run.",
		);
		expect(offload.tasks.get("t1")!.runs).toBe(2);
	});

	it("shows status and logs, steers, continues and cancels through the tools", async () => {
		await call("delegate", { title: "Slow", task: "SLOW work" });
		await vi.waitFor(() => expect(offload.tasks.get("t1")?.status).toBe("running"), WAIT);
		expect(await call("task_status", {})).toMatch(/◐ t1 Slow · running/);
		expect(await call("task_steer", { id: "t1", message: "hurry" })).toContain("sent to the running subagent");
		release();
		await done("t1");
		expect(await call("task_status", { id: "t1", log: 5 })).toMatch(/status: done[\s\S]*\[steer\] hurry/);
		expect(await call("task_steer", { id: "t1", message: "one more thing" })).toContain("the task continues");
		await vi.waitFor(() => expect(offload.tasks.get("t1")?.runs).toBe(2), WAIT);
		await done("t1");

		gate = new Promise<void>((r) => (release = r));
		await call("delegate", { title: "Slow 2", task: "SLOW again" });
		await vi.waitFor(() => expect(offload.tasks.get("t2")?.status).toBe("running"), WAIT);
		expect(await call("task_cancel", { id: "all" })).toContain("Cancelled t2");
		expect(offload.tasks.get("t2")).toMatchObject({ status: "cancelled", cancelledBy: "agent" });
		expect(await call("task_status", { id: "t9" })).toContain('Unknown task "t9"');
	});

	it("isolates a task in a git worktree and reports the branch", async () => {
		expect(await call("delegate", { title: "Add B", task: "WRITE b.txt", isolation: "worktree" })).toContain(
			"Task t1 started",
		);
		await done("t1");
		await vi.waitFor(() => expect(results().join()).toContain("commit(s) on branch"), WAIT);
		const branch = offload.tasks.get("t1")!.worktree!.branch;
		expect(git(repo, "show", `${branch}:b.txt`)).toBe("b");
		expect(fs.existsSync(path.join(repo, "b.txt"))).toBe(false);
		expect(results().join()).toContain("/offload apply t1");

		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			await main.prompt("/offload apply t1");
			expect(log.mock.calls.map((c) => String(c[0])).join("\n")).toContain("Applied the changes of t1");
		} finally {
			log.mockRestore();
		}
		expect(fs.readFileSync(path.join(repo, "b.txt"), "utf8").trim()).toBe("b");
		expect(git(repo, "status", "--porcelain")).toBe("?? b.txt");
	});

	it("gives SDK hosts the config, the agents and the doctor report as data", async () => {
		expect(offload.config().config.resultMaxChars).toBe(2000);
		expect(offload.config().sources.resultMaxChars).toBe("options");
		expect(offload.agents().agents.map((a) => a.name)).toContain("scout");
		const report = await offload.doctor();
		expect(report).toContain("pi-offload doctor");
		expect(report).toContain("default subagent model: faux/brain");
		const unbound = createOffload({ agentDir, configFiles: false });
		await expect(unbound.doctor()).rejects.toThrow("not bound");
	});

	it("runs the slash commands", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const out = async (command: string) => {
				log.mockClear();
				await main.prompt(command);
				return log.mock.calls.map((c) => String(c[0])).join("\n");
			};
			expect(await out("/tasks")).toBe("No tasks.");
			await call("delegate", { title: "Slow", task: "SLOW job" });
			await vi.waitFor(() => expect(offload.tasks.get("t1")?.status).toBe("running"), WAIT);
			expect(await out("/tasks t1")).toContain("t1: Slow");
			expect(await out("/steer t1 use tabs")).toBe("t1: steered");
			expect(await out("/scratchpad Use tabs, not spaces")).toBe("#1 saved; delivered to t1");
			expect(await out("/scratchpad")).toBe("#1 user: Use tabs, not spaces");
			expect(await out("/steer t1")).toContain("Usage");
			expect(await out("/offload log t1")).toContain("[steer] use tabs");
			expect(await out("/offload agents")).toContain("- scout:");
			expect(await out("/offload config")).toMatch(/resultMaxChars\s+2000\s+options/);
			const doctor = await out("/offload doctor");
			expect(doctor).toContain("pi-offload doctor");
			expect(doctor).toContain("default subagent model: faux/brain");
			expect(doctor).toContain("subagents share the main session's credentials");
			expect(doctor).toContain("push: new entries reach running subagents");
			expect(doctor).toContain("1 entry in this session");
			expect(await out("/offload nope")).toContain("Usage");
			expect(await out("/cancel all")).toBe("Cancelled t1");
			expect(await out("/cancel t7")).toContain('Unknown task "t7"');
		} finally {
			log.mockRestore();
		}
		// A user steer leaves a note for the main agent, marked as needing no action.
		expect(JSON.stringify(main.messages)).toContain(
			"no action needed: the user sent task t1 a message directly: use tabs",
		);
	});
});
