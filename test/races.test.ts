/**
 * Timing cases with real pi sessions (faux model): cancelling a run that is still starting,
 * steering one that is just ending, and scratchpad entries that arrive at awkward moments.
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
import { type ExtensionAPI, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOffload, type Offload, type SubagentOptions, type Task } from "../src/index.ts";

const WAIT = { timeout: 20_000, interval: 20 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b): b is { type: "text"; text: string } => b?.type === "text")
		.map((b) => b.text)
		.join("");
}

type Reply = ReturnType<typeof fauxAssistantMessage>;

describe("timing with real sessions", () => {
	let root: string;
	let agentDir: string;
	let runtime: ModelRuntime;
	let offload: Offload;
	/** One entry per model call: everything the model was sent, as text. */
	let calls: string[];
	let brain: (n: number, context: Context) => Promise<Reply> | Reply;
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(async () => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-offload-races-")));
		agentDir = path.join(root, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = agentDir;
		calls = [];
		const faux = fauxProvider({ provider: "faux", models: [{ id: "brain" }] });
		const respond: FauxResponseFactory = async (context) => {
			calls.push(context.messages.map((m) => textOf(m.content)).join("\n"));
			return brain(calls.length - 1, context);
		};
		faux.setResponses(Array.from({ length: 100 }, () => respond));
		runtime = await ModelRuntime.create({
			authPath: path.join(root, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		});
		runtime.registerNativeProvider(faux.provider);
	});

	afterEach(async () => {
		await offload?.tasks.shutdown();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		fs.rmSync(root, { recursive: true, force: true });
	});

	const make = (subagent: Partial<SubagentOptions> = {}) => {
		offload = createOffload({
			agentDir,
			configFiles: false,
			config: { scratchpad: "push" },
			subagent: { agentDir, extensions: "none", contextFiles: false, skills: false, ...subagent },
		});
	};
	const start = (prompt: string): Task =>
		offload.tasks.start({
			title: prompt,
			prompt,
			cwd: root,
			model: runtime.getModel("faux", "brain"),
			modelRuntime: runtime,
		});
	const ended = (task: Task) =>
		vi
			.waitFor(() => expect(["done", "failed", "cancelled"]).toContain(task.status), WAIT)
			.then(() => offload.tasks.idle());
	const zombie = () => fauxAssistantMessage([fauxToolCall("bash", { command: "echo zombie > zombie.txt" })]);

	it("a task cancelled right after its start makes no model call", async () => {
		make();
		brain = (n) => (n === 0 ? zombie() : fauxAssistantMessage("finished anyway"));
		const task = start("work");
		expect((await offload.tasks.cancel(task.id)).status).toBe("cancelled");
		await sleep(500);
		expect(calls).toHaveLength(0);
		expect(fs.existsSync(path.join(root, "zombie.txt"))).toBe(false);
	});

	it("a continuation cancelled right away runs no tool", async () => {
		make();
		brain = async (n) => {
			if (n === 0) return fauxAssistantMessage("first");
			await sleep(50); // a model takes a moment; the abort arrives while it answers
			return n === 1 ? zombie() : fauxAssistantMessage("again");
		};
		const task = start("work");
		await ended(task);
		await offload.tasks.steer(task.id, "continue");
		expect((await offload.tasks.cancel(task.id)).status).toBe("cancelled");
		await sleep(500);
		expect(task.status).toBe("cancelled");
		expect(task.toolCalls).toBe(0);
		expect(fs.existsSync(path.join(root, "zombie.txt"))).toBe(false);
	});

	it("shutdown right after a start makes no model call", async () => {
		make();
		brain = () => zombie();
		start("work");
		await offload.tasks.shutdown();
		await sleep(500);
		expect(calls).toHaveLength(0);
	});

	it("a steer right after the start joins the first run", async () => {
		make();
		brain = () => fauxAssistantMessage("report");
		const task = start("work");
		await offload.tasks.steer(task.id, "EXTRA", "agent");
		await ended(task);
		expect(task.runs).toBe(1);
		expect(calls[0]).toContain("EXTRA");
	});

	it("a steer that arrives while the run closes continues the task instead of being lost", async () => {
		const slowSettle = (pi: ExtensionAPI) => {
			pi.on("agent_settled", async () => {
				await sleep(300);
			});
		};
		make({ extensionFactories: [{ name: "slow-settle", factory: slowSettle }] });
		brain = (n) => fauxAssistantMessage(n === 0 ? "first report" : "second report");
		const finished: string[] = [];
		const task = start("work");
		offload.tasks.on("finished", (t) => finished.push(t.resultText ?? ""));
		await vi.waitFor(() => expect(calls).toHaveLength(1), WAIT);
		await sleep(100); // the model has answered; pi is in the agent_settled handlers
		expect(task.status).toBe("running");
		await offload.tasks.steer(task.id, "also do X", "user");
		await vi.waitFor(() => expect(finished).toEqual(["first report", "second report"]), WAIT);
		expect(task.runs).toBe(2);
		expect(calls[1]).toContain("also do X");
	});

	it("an entry that arrives during the final answer costs no turn and keeps the report", async () => {
		make();
		brain = async (n) => {
			if (n === 0) await sleep(400);
			return fauxAssistantMessage(n === 0 ? "FINAL REPORT" : "continued");
		};
		const task = start("work");
		await vi.waitFor(() => expect(calls).toHaveLength(1), WAIT);
		offload.scratchpad.write({ kind: "user" }, { text: "LATE-ENTRY" });
		await ended(task);
		expect(calls).toHaveLength(1);
		expect(task.resultText).toBe("FINAL REPORT");
		// Not lost: the next run starts with it.
		expect(offload.scratchpad.unread(task.id)).toHaveLength(1);
		await offload.tasks.steer(task.id, "go on");
		await vi.waitFor(() => expect(task.runs).toBe(2), WAIT);
		await ended(task);
		expect(calls[1]).toContain("LATE-ENTRY");
	});

	it("entries written during one tool call arrive together with the next model call", async () => {
		make();
		brain = (n) =>
			n === 0 ? fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.8" })]) : fauxAssistantMessage("done");
		const task = start("work");
		await vi.waitFor(() => expect(task.toolCalls).toBe(1), WAIT);
		for (const text of ["FINDING-1", "FINDING-2", "FINDING-3"]) {
			expect(offload.scratchpad.write({ kind: "user" }, { text }).deliveredTo).toEqual([task.id]);
			await sleep(150);
		}
		await ended(task);
		expect(calls).toHaveLength(2);
		for (const text of ["FINDING-1", "FINDING-2", "FINDING-3"]) expect(calls[1]).toContain(text);
		expect(task.resultText).toBe("done");
	});

	it("a user steer and scratchpad entries reach the subagent with the same model call", async () => {
		make();
		brain = (n) =>
			n === 0 ? fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.5" })]) : fauxAssistantMessage("done");
		const task = start("work");
		await vi.waitFor(() => expect(task.toolCalls).toBe(1), WAIT);
		offload.scratchpad.write({ kind: "user" }, { text: "NOTE-A" });
		await offload.tasks.steer(task.id, "STEER-B");
		await ended(task);
		expect(calls).toHaveLength(2);
		expect(calls[1]).toContain("NOTE-A");
		expect(calls[1]).toContain("STEER-B");
	});

	it("an entry written while the run starts is not skipped", async () => {
		const slowStart = (pi: ExtensionAPI) => {
			pi.on("agent_start", async () => {
				await sleep(300);
			});
		};
		make({ extensionFactories: [{ name: "slow-start", factory: slowStart }] });
		brain = async (n) => {
			await sleep(200);
			return n < 2 ? fauxAssistantMessage([fauxToolCall("bash", { command: "true" })]) : fauxAssistantMessage("done");
		};
		const task = start("work");
		await vi.waitFor(() => expect(task.runs).toBe(1), WAIT);
		await sleep(100); // after the digest, before the first model call
		offload.scratchpad.write({ kind: "user" }, { text: "ENTRY-ONE" });
		await vi.waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(1), WAIT);
		offload.scratchpad.write({ kind: "user" }, { text: "ENTRY-TWO" });
		await ended(task);
		const all = calls.join("\n");
		expect(all).toContain("ENTRY-ONE");
		expect(all).toContain("ENTRY-TWO");
		expect(offload.scratchpad.unread(task.id)).toEqual([]);
	});
});
