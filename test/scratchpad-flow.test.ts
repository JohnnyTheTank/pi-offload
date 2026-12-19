/**
 * The scratchpad end to end with real pi SDK sessions and a faux provider: a running subagent
 * receives another task's entry before its next model call, the writer gets no echo, a task that
 * starts later sees the entry in its digest, finished tasks are not woken, the main agent sees
 * new entries at the start of its turn, and everything survives reopening the main session.
 */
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
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOffload, type Offload, type OffloadConfig } from "../src/index.ts";

const WAIT = { timeout: 20_000, interval: 25 };
const json = (c: Context) => JSON.stringify(c.messages);
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b?.type === "text")
		.map((b) => b.text)
		.join("");
}
const firstUser = (c: Context) => textOf(c.messages.find((x) => x.role === "user")?.content);
const isSubagent = (c: Context) =>
	`${c.systemPrompt ?? ""}${JSON.stringify(c.messages.filter((m) => m.role === "system"))}`.includes(
		"You are a background subagent",
	);
function declaredTools(c: Context): string[] {
	const names = new Set((c.tools ?? []).map((t) => t.name));
	for (const m of c.messages) {
		if (m.role !== "system") continue;
		for (const t of m.toolsAdded ?? []) names.add(t.name);
		for (const t of m.toolsRemoved ?? []) names.delete(t.name);
	}
	return [...names];
}

describe("scratchpad between subagents", () => {
	let root: string;
	let agentDir: string;
	let runtime: ModelRuntime;
	let offload: Offload;
	let main: AgentSession;
	/** Every model context, by role: subagent contexts keyed by their first prompt. */
	let seen: { sub: Record<string, string[]>; main: string[]; tools: Record<string, string[]> };
	let releaseB: () => void;
	let gateB: Promise<void>;
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(async () => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-offload-pad-")));
		agentDir = path.join(root, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = agentDir;
		seen = { sub: {}, main: [], tools: {} };
		gateB = new Promise<void>((r) => (releaseB = r));

		const faux = fauxProvider({ provider: "faux", models: [{ id: "brain" }] });
		const brain: FauxResponseFactory = async (context, options) => {
			if (!isSubagent(context)) {
				seen.main.push(json(context));
				const last = context.messages.at(-1);
				const text = last?.role === "user" ? textOf(last.content) : "";
				const call = text.match(/^CALL (\w+) (.*)$/s);
				if (call) return fauxAssistantMessage([fauxToolCall(call[1]!, JSON.parse(call[2]!))]);
				return fauxAssistantMessage("ok");
			}
			const task = firstUser(context);
			seen.sub[task] ??= [];
			seen.sub[task].push(json(context));
			seen.tools[task] ??= declaredTools(context);
			const results = context.messages.filter((m) => m.role === "toolResult").length;
			if (task.includes("WRITER")) {
				if (results === 0) {
					return fauxAssistantMessage([fauxToolCall("scratchpad_write", { text: "API is GET /users", topic: "api" })]);
				}
				// Give the delivery batch time to go out before the waiting task moves on.
				setTimeout(() => releaseB(), 400);
				return fauxAssistantMessage("writer done");
			}
			if (task.includes("WAITER")) {
				if (results === 0) {
					await new Promise<void>((resolve, reject) => {
						gateB.then(resolve);
						options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					});
					return fauxAssistantMessage([fauxToolCall("scratchpad_read", { since: 99 })]);
				}
				return fauxAssistantMessage("waiter done");
			}
			return fauxAssistantMessage("done");
		};
		faux.setResponses(Array.from({ length: 200 }, () => brain));
		runtime = await ModelRuntime.create({
			authPath: path.join(root, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		});
		runtime.registerNativeProvider(faux.provider);
	});

	afterEach(async () => {
		await offload?.tasks.shutdown();
		main?.dispose();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		fs.rmSync(root, { recursive: true, force: true });
	});

	async function open(sessionManager: SessionManager, scratchpad: OffloadConfig["scratchpad"] = "push") {
		offload = createOffload({
			agentDir,
			configFiles: false,
			config: { scratchpad },
			subagent: { agentDir, extensions: "none", contextFiles: false, skills: false },
		});
		const loader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			noExtensions: true,
			noContextFiles: true,
			noSkills: true,
			extensionFactories: [offload.extension],
		});
		await loader.reload();
		({ session: main } = await createAgentSession({
			cwd: root,
			agentDir,
			modelRuntime: runtime,
			model: runtime.getModel("faux", "brain"),
			resourceLoader: loader,
			sessionManager,
		}));
		await main.bindExtensions({});
	}

	const start = (title: string, prompt: string) =>
		offload.tasks.start({ title, prompt, cwd: root, model: runtime.getModel("faux", "brain"), modelRuntime: runtime });
	const settled = async (id: string) => {
		await vi.waitFor(() => expect(["done", "failed", "cancelled"]).toContain(offload.tasks.get(id)?.status), WAIT);
		await offload.tasks.idle();
		return offload.tasks.get(id)!;
	};

	it("delivers entries to running tasks, keeps them and shows them to later tasks and the main agent", async () => {
		const sessionsDir = path.join(root, "sessions");
		await open(SessionManager.create(root, sessionsDir));

		const waiter = start("waiter", "WAITER: wait, then read");
		await vi.waitFor(() => expect(seen.sub["WAITER: wait, then read"]?.length).toBe(1), WAIT);
		const writer = start("writer", "WRITER: publish the API");
		expect((await settled(writer.id)).status).toBe("done");
		expect((await settled(waiter.id)).status).toBe("done");

		// The writer was told who received the entry, and never got its own entry back.
		const writerContexts = seen.sub["WRITER: publish the API"]!;
		expect(writerContexts.at(-1)).toContain("#1 saved; delivered to t1");
		expect(writerContexts.join("")).not.toContain("New entry from other agents");
		// The writer's first context listed the running waiter as a peer.
		expect(writerContexts[0]).toContain('t1 \\"waiter\\" (running');

		// The waiter had the entry before its second model call, and it shows in its transcript.
		const waiterContexts = seen.sub["WAITER: wait, then read"]!;
		expect(waiterContexts[0]).not.toContain("API is GET /users");
		expect(waiterContexts[1]).toContain('#1 t2 \\"writer\\" [api]: API is GET /users');
		expect(offload.tasks.transcript(waiter.id).some((e) => e.kind === "note" && e.text.includes("#1 t2"))).toBe(true);

		// Every subagent has both tools.
		expect(seen.tools["WAITER: wait, then read"]).toEqual(
			expect.arrayContaining(["scratchpad_write", "scratchpad_read"]),
		);

		// The user writes: finished tasks are not woken.
		const { deliveredTo } = offload.scratchpad.write({ kind: "user" }, { text: "Use tabs everywhere" });
		expect(deliveredTo).toEqual([]);
		await new Promise((r) => setTimeout(r, 400));
		expect(offload.tasks.get(writer.id)?.runs).toBe(1);
		expect(offload.tasks.get(waiter.id)?.status).toBe("done");

		// A task that starts later gets everything unread in its first context.
		const late = start("late", "LATE: anything");
		await settled(late.id);
		const lateContext = seen.sub["LATE: anything"]![0]!;
		expect(lateContext).toContain("API is GET /users");
		expect(lateContext).toContain("#2 user: Use tabs everywhere");

		// The main agent sees new entries at the start of its next turn, once.
		await main.prompt("hello");
		expect(seen.main.at(-1)).toContain("API is GET /users");
		await main.prompt("again");
		expect(seen.main.at(-1)!.match(/Entries you have not seen/g)?.length ?? 0).toBe(1);

		// The main agent can write and read.
		await main.prompt('CALL scratchpad_write {"text":"Release on Friday","to":["t3"]}');
		expect(seen.main.at(-1)).toContain("#3 saved; no task is running right now");
		await main.prompt('CALL scratchpad_read {"topic":"api"}');
		expect(seen.main.at(-1)).toContain('#1 t2 \\"writer\\" [api]: API is GET /users');

		// Reopening the main session restores entries and read cursors.
		const file = main.sessionManager.getSessionFile()!;
		await offload.tasks.shutdown();
		main.dispose();
		await open(SessionManager.open(file, sessionsDir));
		expect(offload.scratchpad.read().map((e) => e.seq)).toEqual([1, 2, 3]);
		expect(offload.scratchpad.seen("t1")).toBeGreaterThanOrEqual(1);
		expect(offload.scratchpad.unread("main")).toEqual([]);
		expect(offload.scratchpad.write({ kind: "user" }, { text: "after restart" }).entry.seq).toBe(4);
	});

	it('"pull" shows entries at the start of a run only; "off" removes the tools', async () => {
		await open(SessionManager.inMemory(root), "pull");
		const waiter = start("waiter", "WAITER: wait, then read");
		await vi.waitFor(() => expect(seen.sub["WAITER: wait, then read"]?.length).toBe(1), WAIT);
		const writer = start("writer", "WRITER: publish the API");
		await settled(writer.id);
		await settled(waiter.id);
		expect(seen.sub["WRITER: publish the API"]!.at(-1)).toContain("#1 saved; no task is running right now");
		expect(seen.sub["WAITER: wait, then read"]!.join("")).not.toContain("API is GET /users");
		const late = start("late", "LATE: anything");
		await settled(late.id);
		expect(seen.sub["LATE: anything"]![0]).toContain("API is GET /users");
		await offload.tasks.shutdown();
		main.dispose();

		seen = { sub: {}, main: [], tools: {} };
		await open(SessionManager.inMemory(root), "off");
		const plain = start("plain", "PLAIN: anything");
		await settled(plain.id);
		expect(seen.tools["PLAIN: anything"]).not.toContain("scratchpad_write");
		await main.prompt("hello");
		expect(declaredToolsOfMain(seen.main.at(-1)!)).not.toContain("scratchpad_write");
	});
});

/** Tool names declared in a serialized main context (system messages carry toolsAdded). */
function declaredToolsOfMain(serialized: string): string[] {
	const messages = JSON.parse(serialized) as Context["messages"];
	return declaredTools({ messages } as Context);
}
