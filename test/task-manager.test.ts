import { describe, expect, it, vi } from "vitest";
import { resultMessage } from "../src/core/format.ts";
import { TIME_UP_MESSAGE, WRAP_UP_MESSAGE } from "../src/core/limits.ts";
import type { Task, WorkspaceProvider, WorktreeInfo } from "../src/core/types.ts";
import { TaskError, TaskManager, type TaskManagerOptions, toRecord } from "../src/sdk/task-manager.ts";
import type { SubagentEvent, SubagentHandle, TaskSpec, UsageReport } from "../src/sdk/types.ts";

/** A fake subagent the test drives by hand. */
class FakeSession implements SubagentHandle {
	prompts: string[] = [];
	steers: string[] = [];
	aborted = 0;
	disposed = false;
	promptError?: Error;
	/** What steer() resolves to; `false` means the run just ended. */
	steerResult: unknown;
	disposeMs = 0;
	constructor(
		readonly emit: (e: SubagentEvent) => void,
		readonly spec: TaskSpec,
		readonly sessionFile?: string,
	) {}
	async prompt(text: string) {
		this.prompts.push(text);
		if (this.promptError) throw this.promptError;
	}
	async steer(text: string) {
		if (this.steerResult !== false) this.steers.push(text);
		return this.steerResult;
	}
	async abort() {
		this.aborted++;
		this.emit({ type: "settled", aborted: true });
	}
	async dispose() {
		if (this.disposeMs) await new Promise((resolve) => setTimeout(resolve, this.disposeMs));
		this.disposed = true;
	}
	finish(text = "ok") {
		this.emit({ type: "settled", aborted: false, text });
	}
	turn(text = "", usage?: Partial<UsageReport["usage"]>) {
		this.emit({
			type: "turn",
			text,
			usage: usage
				? {
						provider: "p",
						model: "m",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							...usage,
						} as UsageReport["usage"],
					}
				: undefined,
		});
	}
}

interface SetupOptions {
	maxConcurrent?: number;
	maxRetained?: number;
	failCreate?: boolean;
	workspace?: WorkspaceProvider;
	sessionFile?: (task: Task) => string | undefined;
	/** Session creation waits for this. */
	creating?: Promise<void>;
	disposeMs?: number;
	runCommand?: TaskManagerOptions["runCommand"];
	scheduler?: TaskManagerOptions["scheduler"];
}

function setup(opts: SetupOptions = {}) {
	const sessions = new Map<string, FakeSession>();
	const created: { id: string; spec: TaskSpec }[] = [];
	const tasks = new TaskManager({
		maxConcurrent: opts.maxConcurrent,
		maxRetained: opts.maxRetained,
		workspace: opts.workspace,
		runCommand: opts.runCommand,
		scheduler: opts.scheduler,
		loadTranscript: (task) => [{ kind: "assistant", text: `loaded ${task.id}`, at: 0 }],
		createSession: async (task, spec, emit) => {
			if (opts.failCreate) throw new Error("no model");
			await opts.creating;
			created.push({ id: task.id, spec });
			const s = new FakeSession(emit, spec, opts.sessionFile?.(task));
			s.disposeMs = opts.disposeMs ?? 0;
			sessions.set(task.id, s);
			return s;
		},
	});
	const finished: Task[] = [];
	tasks.on("finished", (t) => finished.push({ ...t }));
	const session = async (id: string, prompts = 1) => {
		await vi.waitFor(() => expect(sessions.get(id)?.prompts.length).toBeGreaterThanOrEqual(prompts));
		return sessions.get(id)!;
	};
	const finishedCount = (n: number) => vi.waitFor(() => expect(finished.length).toBe(n));
	return { tasks, sessions, created, finished, session, finishedCount };
}

const spec = (title: string, extra: Partial<TaskSpec> = {}): TaskSpec => ({
	title,
	prompt: `do ${title}`,
	cwd: "/tmp",
	...extra,
});

describe("TaskManager", () => {
	it("starts, reports activity and usage, and finishes", async () => {
		const { tasks, finished, session, finishedCount } = setup();
		const usages: UsageReport[] = [];
		tasks.on("usage", (_t, r) => usages.push(r));
		const t = tasks.start(spec("a"));
		expect(t.id).toBe("t1");
		expect(t.status).toBe("running");
		const s = await session("t1");
		expect(s.prompts).toEqual(["do a"]);

		s.emit({ type: "tool_start", name: "bash", summary: "npm test" });
		expect(tasks.get("t1")!.activity).toBe("bash npm test");
		s.turn("checking", { input: 10, cacheRead: 5, output: 5, cost: { total: 0.01 } as never });
		expect(tasks.get("1")!.toolCalls).toBe(1);
		expect(tasks.get("t1")!.turns).toBe(1);
		expect(usages).toHaveLength(1);

		s.finish("result!");
		expect(tasks.get("t1")!.status).toBe("done");
		await finishedCount(1);
		expect(finished[0]!.resultText).toBe("result!");
		expect(finished[0]!.usage).toEqual({ input: 10, output: 5, cacheRead: 5, cost: 0.01 });
	});

	it("counts cache reads apart: each call re-reads the whole cached prefix", async () => {
		const { tasks, session } = setup();
		tasks.start(spec("a"));
		const s = await session("t1");
		for (let i = 0; i < 3; i++) s.turn("", { input: 100, cacheWrite: 50, cacheRead: 10_000, output: 20 });
		expect(tasks.get("t1")!.usage).toMatchObject({ input: 450, output: 60, cacheRead: 30_000 });
	});

	it("records a transcript", async () => {
		const { tasks, session } = setup();
		tasks.start(spec("a"));
		const s = await session("t1");
		s.emit({ type: "tool_start", name: "read", summary: "a.ts" });
		s.emit({ type: "tool_end", name: "read", isError: false, text: "content" });
		s.turn("thinking out loud");
		await tasks.steer("t1", "faster");
		expect(tasks.transcript("t1").map((e) => e.kind)).toEqual(["prompt", "tool", "tool_result", "assistant", "steer"]);
	});

	it("queues beyond maxConcurrent and starts the next when a slot frees", async () => {
		const { tasks, session } = setup({ maxConcurrent: 1 });
		tasks.start(spec("a"));
		const b = tasks.start(spec("b"));
		expect(b.status).toBe("queued");
		(await session("t1")).finish();
		expect(tasks.get("t2")!.status).toBe("running");
		await session("t2");
	});

	it("configure() raises the limit and starts queued tasks", async () => {
		const { tasks, session } = setup({ maxConcurrent: 1 });
		tasks.start(spec("a"));
		tasks.start(spec("b"));
		expect(tasks.get("t2")!.status).toBe("queued");
		tasks.configure({ maxConcurrent: 2 });
		expect(tasks.maxConcurrent).toBe(2);
		expect(tasks.get("t2")!.status).toBe("running");
		await session("t2");
	});

	describe("scheduler", () => {
		it("starts the picked tasks in the picked order and leaves the rest queued", async () => {
			const { tasks, session } = setup({ maxConcurrent: 1 });
			const seen: { queued: string[]; running: string[]; free: number }[] = [];
			let hold = true;
			tasks.setScheduler(({ queued, running, free }) => {
				seen.push({ queued: queued.map((t) => t.id), running: running.map((t) => t.id), free });
				return hold ? [] : queued.map((t) => t.id).reverse();
			});
			tasks.start(spec("a"));
			tasks.start(spec("b"));
			tasks.start(spec("c"));
			expect(tasks.list().map((t) => t.status)).toEqual(["queued", "queued", "queued"]);
			expect(seen.at(-1)).toEqual({ queued: ["t1", "t2", "t3"], running: [], free: 1 });

			hold = false;
			tasks.schedule();
			// One slot: only the first pick starts.
			expect(tasks.list().map((t) => t.status)).toEqual(["queued", "queued", "running"]);
			// No free slot: the scheduler is not asked.
			const asked = seen.length;
			tasks.schedule();
			expect(seen.length).toBe(asked);

			(await session("t3")).finish();
			expect(tasks.list().map((t) => t.status)).toEqual(["queued", "running", "done"]);
			expect(seen.at(-1)).toEqual({ queued: ["t1", "t2"], running: [], free: 1 });
			await session("t2");
		});

		it("ignores picks that are unknown or not queued, and never starts more than the slots allow", async () => {
			const { tasks, session } = setup({ maxConcurrent: 2, scheduler: () => ["nope", "t1", "1", "t3", "t2"] });
			tasks.start(spec("a"));
			expect(tasks.get("t1")!.status).toBe("running");
			tasks.start(spec("b"));
			tasks.start(spec("c"));
			tasks.start(spec("d"));
			expect(tasks.list().map((t) => t.status)).toEqual(["running", "running", "queued", "queued"]);
			// t4 is never picked: it stays queued although a slot frees up.
			(await session("t1")).finish();
			(await session("t2")).finish();
			expect(tasks.list().map((t) => t.status)).toEqual(["done", "done", "running", "queued"]);
			await session("t3");
		});

		it("gates continuations and goes back to oldest first without a scheduler", async () => {
			const { tasks, session, finishedCount } = setup({ maxConcurrent: 1, scheduler: () => [] });
			tasks.start(spec("a"));
			tasks.start(spec("b"));
			expect(tasks.active().map((t) => t.status)).toEqual(["queued", "queued"]);
			tasks.setScheduler(undefined);
			expect(tasks.get("t1")!.status).toBe("running");
			tasks.setScheduler(() => []);
			(await session("t1")).finish();
			await finishedCount(1);
			await tasks.steer("t1", "more");
			expect(tasks.active().map((t) => t.status)).toEqual(["queued", "queued"]);
			tasks.setScheduler(({ queued }) => queued.map((t) => t.id));
			expect(tasks.get("t1")!.status).toBe("running");
			expect((await session("t1", 2)).prompts[1]).toBe("more");
		});

		it("runs one more round when a listener asks for one while tasks are starting", async () => {
			const { tasks, session } = setup({ maxConcurrent: 2 });
			const alone = new Set<string>();
			const rounds: string[][] = [];
			// t1 runs alone: nothing else starts while it runs, also not in the round that starts it.
			tasks.setScheduler(({ queued, running }) => {
				rounds.push(queued.map((t) => t.id));
				if (running.some((t) => alone.has(t.id))) return [];
				const first = queued.find((t) => alone.has(t.id));
				return first ? (running.length ? [] : [first.id]) : queued.map((t) => t.id);
			});
			alone.add("t1");
			tasks.on("update", (t) => {
				if (t.status === "running") tasks.schedule();
			});
			tasks.start(spec("a"));
			tasks.start(spec("b"));
			expect(tasks.list().map((t) => t.status)).toEqual(["running", "queued"]);
			(await session("t1")).finish();
			expect(tasks.get("t2")!.status).toBe("running");
			await session("t2");
			expect(rounds.length).toBeGreaterThan(2);
		});

		it("is not asked during shutdown", async () => {
			const scheduler = vi.fn(() => [] as string[]);
			const { tasks } = setup({ scheduler });
			tasks.start(spec("a"));
			const calls = scheduler.mock.calls.length;
			await tasks.shutdown();
			expect(scheduler.mock.calls.length).toBe(calls);
			expect(tasks.list()).toEqual([]);
		});
	});

	describe("requeue", () => {
		it("puts a restored task that never ran back in the queue with its own prompt", async () => {
			const a = setup({ maxConcurrent: 1 });
			a.tasks.start(spec("a"));
			a.tasks.start(spec("b"));
			await a.session("t1");
			const records = a.tasks.list().map(toRecord);

			const b = setup();
			b.tasks.restore(records, (t) => spec(t.title));
			expect(b.tasks.list().map((t) => t.status)).toEqual(["interrupted", "interrupted"]);
			expect(b.tasks.canContinue("t2")).toBe(false);
			expect(b.tasks.requeue("t2")).toBe(true);
			expect(b.tasks.get("t2")).toMatchObject({ status: "running", error: undefined, endedAt: undefined });
			expect((await b.session("t2")).prompts).toEqual(["do b"]);
			// Unknown, active, and tasks that ran are left alone.
			expect(b.tasks.requeue("t9")).toBe(false);
			expect(b.tasks.requeue("t2")).toBe(false);
			(await b.session("t2")).finish();
			await b.finishedCount(1);
			expect(b.tasks.requeue("t2")).toBe(false);
			expect(b.tasks.get("t2")!.status).toBe("done");
		});

		it("requeues a task cancelled in the queue, through the scheduler", async () => {
			const { tasks, session, finishedCount } = setup({ maxConcurrent: 1 });
			tasks.start(spec("a"));
			tasks.start(spec("b"));
			await tasks.cancel("t2", "agent");
			await finishedCount(1);
			let hold = true;
			tasks.setScheduler(({ queued }) => (hold ? [] : queued.map((t) => t.id)));
			(await session("t1")).finish();
			await finishedCount(2);
			expect(tasks.requeue("t2")).toBe(true);
			expect(tasks.get("t2")).toMatchObject({ status: "queued", cancelledBy: undefined });
			hold = false;
			tasks.schedule();
			expect((await session("t2")).prompts).toEqual(["do b"]);
		});
	});

	it("steers a running task and continues a finished one", async () => {
		const { tasks, finished, session, finishedCount } = setup();
		const steered: string[] = [];
		tasks.on("steered", (t, m, by) => steered.push(`${t.id}:${by}:${m}`));
		tasks.start(spec("a"));
		const s = await session("t1");
		await tasks.steer("t1", "use pnpm", "agent");
		expect(s.steers).toEqual(["use pnpm"]);

		s.finish("first");
		await finishedCount(1);
		await tasks.steer("t1", "now also lint");
		expect(tasks.get("t1")!.status).toBe("running");
		await session("t1", 2);
		expect(s.prompts).toEqual(["do a", "now also lint"]);
		s.finish("second");
		await finishedCount(2);
		expect(finished.map((f) => f.resultText)).toEqual(["first", "second"]);
		expect(tasks.get("t1")!.runs).toBe(2);
		expect(steered).toEqual(["t1:agent:use pnpm", "t1:user:now also lint"]);
	});

	it("queues a continuation when all slots are busy", async () => {
		const { tasks, session, finishedCount } = setup({ maxConcurrent: 1 });
		tasks.start(spec("a"));
		const s1 = await session("t1");
		s1.finish();
		await finishedCount(1);
		tasks.start(spec("b"));
		await tasks.steer("t1", "more");
		expect(tasks.get("t1")!.status).toBe("queued");
		(await session("t2")).finish();
		await session("t1", 2);
		expect(tasks.get("t1")!.status).toBe("running");
	});

	it("appends steering to a queued task's prompt", async () => {
		const { tasks, session } = setup({ maxConcurrent: 1 });
		tasks.start(spec("a"));
		tasks.start(spec("b"));
		await tasks.steer("t2", "be quick");
		(await session("t1")).finish();
		const s2 = await session("t2");
		expect(s2.prompts[0]).toContain("be quick");
	});

	it("rejects empty messages and unknown ids with typed errors", async () => {
		const { tasks } = setup();
		await expect(tasks.steer("t9", "x")).rejects.toMatchObject({ code: "unknown_task" });
		tasks.start(spec("a"));
		await expect(tasks.steer("t1", "  ")).rejects.toBeInstanceOf(TaskError);
	});

	it("cancels running and queued tasks", async () => {
		const { tasks, finished, session, finishedCount } = setup({ maxConcurrent: 1 });
		tasks.start(spec("a"));
		tasks.start(spec("b"));
		const s = await session("t1");
		await tasks.cancel("t2", "agent");
		expect(tasks.get("t2")!.status).toBe("cancelled");
		await tasks.cancel("t1", "user");
		expect(s.aborted).toBe(1);
		expect(tasks.get("t1")!.status).toBe("cancelled");
		expect(tasks.get("t1")!.cancelledBy).toBe("user");
		await finishedCount(2);
		expect(finished.map((f) => `${f.id}:${f.status}:${f.cancelledBy}`)).toEqual([
			"t2:cancelled:agent",
			"t1:cancelled:user",
		]);
	});

	it("fails when the session cannot be created or the run errors", async () => {
		const a = setup({ failCreate: true });
		a.tasks.start(spec("a"));
		await vi.waitFor(() => expect(a.tasks.get("t1")!.status).toBe("failed"));
		expect(a.tasks.get("t1")!.error).toBe("no model");

		const b = setup();
		b.tasks.start(spec("b"));
		const s = await b.session("t1");
		s.emit({ type: "settled", aborted: false, text: "partial", error: "rate limited" });
		expect(b.tasks.get("t1")!.status).toBe("failed");
		expect(b.tasks.get("t1")!.error).toBe("rate limited");
	});

	it("asks to wrap up at the turn limit and aborts after the grace turns", async () => {
		const { tasks, session } = setup();
		tasks.start(spec("a", { maxTurns: 2, graceTurns: 1 }));
		const s = await session("t1");
		s.turn("one");
		expect(s.steers).toEqual([]);
		s.turn("two");
		expect(s.steers).toEqual([WRAP_UP_MESSAGE]);
		s.turn("three");
		await vi.waitFor(() => expect(tasks.get("t1")!.status).toBe("failed"));
		expect(s.aborted).toBe(1);
		expect(tasks.get("t1")!.error).toMatch(/turn limit of 2/);
	});

	it("does not ask to wrap up after a final answer, and failed turns do not count", async () => {
		const { tasks, session } = setup();
		tasks.start(spec("a", { maxTurns: 2, graceTurns: 0 }));
		const s = await session("t1");
		s.emit({ type: "turn", text: "", failed: true, toolCalls: 0 });
		s.emit({ type: "turn", text: "", toolCalls: 1 });
		expect(s.steers).toEqual([]);
		// The limit is reached by the final answer: a message now would start another turn.
		s.emit({ type: "turn", text: "report", toolCalls: 0 });
		expect(s.steers).toEqual([]);
		expect(s.aborted).toBe(0);
		s.finish("report");
		expect(tasks.get("t1")).toMatchObject({ status: "done", resultText: "report" });
		expect(tasks.get("t1")!.wrappedUp).toBeUndefined();
	});

	it("asks to wrap up only after a turn with tool calls and notes it on the task", async () => {
		const { tasks, session } = setup();
		tasks.start(spec("a", { maxTurns: 1, graceTurns: 2 }));
		const s = await session("t1");
		s.emit({ type: "turn", text: "", toolCalls: 2 });
		expect(s.steers).toEqual([WRAP_UP_MESSAGE]);
		expect(tasks.get("t1")!.wrappedUp).toBe("turns");
		s.emit({ type: "turn", text: "final", toolCalls: 0 });
		s.finish("final");
		expect(tasks.get("t1")).toMatchObject({ status: "done", wrappedUp: "turns" });
	});

	it("says why a task cannot be continued and tracks whether its result was read", async () => {
		const { tasks, session, finishedCount } = setup({ maxRetained: 0 });
		const reads: string[] = [];
		tasks.on("read", (t) => reads.push(t.id));
		tasks.start(spec("a"));
		const s = await session("t1");
		expect(tasks.continueRefusal("t1")).toBe("it is still running");
		tasks.markRead("t1"); // ignored while it runs
		s.finish("x");
		await finishedCount(1);
		await vi.waitFor(() => expect(s.disposed).toBe(true));
		expect(tasks.continueRefusal("t1")).toBe("its session was released and not saved");
		expect(tasks.canContinue("t1")).toBe(false);
		tasks.markRead("t1");
		tasks.markRead("t1");
		expect(reads).toEqual(["t1"]);
		expect(tasks.get("t1")!.readAt).toBeTypeOf("number");
	});

	it("asks to wrap up at the time limit, then stops the run so it can be continued", async () => {
		vi.useFakeTimers();
		try {
			const { tasks, sessions } = setup({ sessionFile: () => "/s.jsonl" });
			tasks.start(spec("a", { timeoutMs: 60_000 }));
			await vi.waitFor(() => expect(sessions.get("t1")?.prompts.length).toBe(1));
			const s = sessions.get("t1")!;
			vi.advanceTimersByTime(60_001);
			expect(s.steers).toEqual([TIME_UP_MESSAGE]);
			expect(tasks.get("t1")).toMatchObject({ status: "running", wrappedUp: "time" });
			// It does not stop: the grace time ends the run.
			vi.advanceTimersByTime(2 * 60_000);
			await vi.waitFor(() => expect(tasks.get("t1")!.status).toBe("interrupted"));
			expect(tasks.get("t1")!.error).toMatch(/time limit of 1 min/);
			expect(tasks.canContinue("t1")).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("finishes normally when the subagent wraps up at the time limit", async () => {
		vi.useFakeTimers();
		try {
			const { tasks, sessions } = setup();
			tasks.start(spec("a", { timeoutMs: 60_000 }));
			await vi.waitFor(() => expect(sessions.get("t1")?.prompts.length).toBe(1));
			const s = sessions.get("t1")!;
			vi.advanceTimersByTime(60_001);
			s.emit({ type: "turn", text: "", toolCalls: 1 }); // started before it saw the request
			s.emit({ type: "turn", text: "report", toolCalls: 0 });
			s.finish("report");
			expect(tasks.get("t1")).toMatchObject({ status: "done", wrappedUp: "time", resultText: "report" });
		} finally {
			vi.useRealTimers();
		}
	});

	it("stops the time limit's clock while the task waits in watch", async () => {
		vi.useFakeTimers();
		try {
			const { tasks, sessions } = setup();
			tasks.start(spec("a", { timeoutMs: 60_000 }));
			await vi.waitFor(() => expect(sessions.get("t1")?.prompts.length).toBe(1));
			const s = sessions.get("t1")!;
			vi.advanceTimersByTime(40_000);
			s.emit({ type: "tool_start", name: "watch", summary: "app.log /ERROR/", key: "w" });
			vi.advanceTimersByTime(10 * 60_000);
			expect(s.steers).toEqual([]);
			s.emit({ type: "tool_end", name: "watch", isError: false, text: "matched", key: "w" });
			vi.advanceTimersByTime(19_000);
			expect(s.steers).toEqual([]);
			vi.advanceTimersByTime(2_000);
			expect(s.steers).toEqual([TIME_UP_MESSAGE]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("reports a long tool call and a stretch without progress once each, not time in watch", async () => {
		vi.useFakeTimers();
		try {
			const { tasks, sessions } = setup();
			const stalls: string[] = [];
			tasks.on("stalled", (t, reason) => stalls.push(`${t.id}: ${reason}`));
			tasks.start(spec("a"));
			await vi.waitFor(() => expect(sessions.get("t1")?.prompts.length).toBe(1));
			const s = sessions.get("t1")!;
			const call = (key: string, isError = false) => {
				s.emit({ type: "tool_start", name: "read", summary: key, key });
				s.emit({ type: "tool_end", name: "read", isError, text: "", key });
			};
			call("a");
			// The same read again and again is no progress.
			for (let i = 0; i < 12; i++) {
				vi.advanceTimersByTime(60_000);
				call("a");
			}
			expect(stalls).toEqual([expect.stringMatching(/^t1: no progress for 1\d min/)]);
			call("b"); // progress again
			s.emit({ type: "tool_start", name: "bash", summary: "npm run build", key: "c" });
			vi.advanceTimersByTime(6 * 60_000);
			expect(stalls[1]).toMatch(/^t1: a tool call \(bash npm run build\) has been running for \d min/);
			s.emit({ type: "tool_end", name: "bash", isError: false, text: "", key: "c" });
			s.emit({ type: "tool_start", name: "watch", summary: "log", key: "w" });
			vi.advanceTimersByTime(60 * 60_000);
			expect(stalls).toHaveLength(2);
			expect(tasks.transcript("t1").some((e) => e.kind === "info" && e.text.startsWith("stalled?"))).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	describe("verify", () => {
		/** A command runner that answers with the given exit codes in turn, and records where it ran. */
		const runner = (codes: (number | null)[]) => {
			const calls: { command: string; cwd: string }[] = [];
			const stops: number[] = [];
			const run: NonNullable<TaskManagerOptions["runCommand"]> = (command, cwd) => {
				calls.push({ command, cwd });
				const code = codes.shift() ?? 0;
				return {
					done: Promise.resolve({ output: `line 1\nFAIL code ${code}\n`, code, timedOut: false }),
					stop: () => stops.push(calls.length),
				};
			};
			return { run, calls, stops };
		};

		it("checks the work after a run and reports a pass", async () => {
			const r = runner([0]);
			const { tasks, session, finishedCount } = setup({ runCommand: r.run });
			tasks.start(spec("a", { verify: "npm test", cwd: "/repo" }));
			(await session("t1")).finish("all good");
			await finishedCount(1);
			expect(r.calls).toEqual([{ command: "npm test", cwd: "/repo" }]);
			expect(tasks.get("t1")).toMatchObject({
				status: "done",
				resultText: "all good",
				verify: { command: "npm test", ok: true, exitCode: 0, fixRuns: 0 },
			});
		});

		it("sends a failure back to the subagent once, then reports the outcome", async () => {
			const r = runner([1, 0]);
			const { tasks, session, finishedCount } = setup({ runCommand: r.run });
			tasks.start(spec("a", { verify: "npm test" }));
			const s = await session("t1");
			s.finish("done, tests pass");
			await vi.waitFor(() => expect(s.prompts).toHaveLength(2));
			expect(s.prompts[1]).toContain("`npm test` after your report, and it failed (exit 1)");
			expect(s.prompts[1]).toContain("FAIL code 1");
			expect(tasks.get("t1")!.status).toBe("running");
			s.finish("fixed");
			await finishedCount(1);
			expect(tasks.get("t1")).toMatchObject({ status: "done", resultText: "fixed", verify: { ok: true, fixRuns: 1 } });
			expect(resultMessage(tasks.get("t1")!, 1000)).toContain(
				"Verify `npm test` (run by pi-offload): passed after 1 fix run.",
			);
		});

		it("reports a check that still fails after the fix runs, with the end of its output", async () => {
			const r = runner([2, 2]);
			const { tasks, session, finishedCount } = setup({ runCommand: r.run });
			tasks.start(spec("a", { verify: "make check", verifyRetries: 1 }));
			const s = await session("t1");
			s.finish("works");
			await vi.waitFor(() => expect(s.prompts).toHaveLength(2));
			s.finish("works now");
			await finishedCount(1);
			const task = tasks.get("t1")!;
			expect(task).toMatchObject({ status: "done", verify: { ok: false, exitCode: 2, fixRuns: 1 } });
			const message = resultMessage(task, 1000);
			expect(message).toContain("Verify `make check` (run by pi-offload): failed (exit 2) after 1 fix run.");
			expect(message).toContain("FAIL code 2");
		});

		it("reports at once with verifyRetries 0 and stops the check when the task is cancelled", async () => {
			const r = runner([1]);
			const { tasks, session, finishedCount } = setup({ runCommand: r.run });
			tasks.start(spec("a", { verify: "false", verifyRetries: 0 }));
			(await session("t1")).finish();
			await finishedCount(1);
			expect(tasks.get("t1")!.verify).toMatchObject({ ok: false, fixRuns: 0 });

			let resolve!: (r: { output: string; code: number | null; timedOut: boolean }) => void;
			const stops: string[] = [];
			const slow = setup({
				runCommand: () => ({
					done: new Promise((res) => {
						resolve = res;
					}),
					stop: () => stops.push("stopped"),
				}),
			});
			slow.tasks.start(spec("b", { verify: "sleep 100" }));
			(await slow.session("t1")).finish();
			await vi.waitFor(() => expect(slow.tasks.get("t1")!.activity).toBe("verifying: sleep 100"));
			await slow.tasks.cancel("t1");
			expect(stops).toEqual(["stopped"]);
			resolve({ output: "", code: null, timedOut: false });
			await slow.finishedCount(1);
			expect(slow.tasks.get("t1")!.status).toBe("cancelled");
			expect(slow.tasks.get("t1")!.verify).toBeUndefined();
		});
	});

	it("counts tool calls that failed and never succeeded with the same arguments", async () => {
		const { tasks, session } = setup();
		tasks.start(spec("a"));
		const s = await session("t1");
		const call = (key: string, isError: boolean) => {
			s.emit({ type: "tool_start", name: "bash", summary: key, key });
			s.emit({ type: "tool_end", name: "bash", isError, text: "", key });
		};
		call("test", true);
		call("test", false); // fixed
		call("lint", true);
		call("deploy", true);
		s.emit({ type: "compacted" });
		s.emit({ type: "turn", text: "", contextPercent: 84 });
		s.finish("done");
		expect(tasks.get("t1")).toMatchObject({ toolErrors: 2, contextPercent: 84, compactions: 1 });
	});

	it("releases sessions whose results were read before unread ones and ones with open questions", async () => {
		const { tasks, sessions, session, finishedCount } = setup({ maxRetained: 2 });
		tasks.start(spec("a"));
		tasks.start(spec("b"));
		tasks.start(spec("c"));
		const s1 = await session("t1");
		tasks.ask("t1", { seq: 1, text: "?", to: ["main"] });
		s1.finish();
		await finishedCount(1);
		(await session("t2")).finish();
		await finishedCount(2);
		tasks.markRead("t2");
		(await session("t3")).finish();
		await finishedCount(3);
		// t1 finished first, but it waits for an answer; t2's result was read.
		await vi.waitFor(() => expect(sessions.get("t2")!.disposed).toBe(true));
		expect(sessions.get("t1")!.disposed).toBe(false);
		expect(sessions.get("t3")!.disposed).toBe(false);
	});

	it("releases old sessions; a released task without a saved session cannot continue", async () => {
		const { tasks, sessions, session, finishedCount } = setup({ maxRetained: 1 });
		tasks.start(spec("a"));
		tasks.start(spec("b"));
		(await session("t1")).finish();
		(await session("t2")).finish();
		await finishedCount(2);
		await vi.waitFor(() => expect(sessions.get("t1")!.disposed).toBe(true));
		expect(sessions.get("t2")!.disposed).toBe(false);
		expect(tasks.canContinue("t1")).toBe(false);
		await expect(tasks.steer("t1", "more")).rejects.toMatchObject({ code: "not_resumable" });

		tasks.start(spec("c"));
		const s3 = await session("t3");
		await tasks.shutdown();
		expect(s3.aborted).toBe(1);
		expect(s3.disposed).toBe(true);
		expect(tasks.list()).toEqual([]);
	});

	it("resumes a released task from its saved session", async () => {
		const { tasks, created, session, finishedCount } = setup({
			maxRetained: 0,
			sessionFile: (t) => `/s/${t.id}.jsonl`,
		});
		tasks.start(spec("a"));
		(await session("t1")).finish();
		await finishedCount(1);
		expect(tasks.get("t1")!.sessionFile).toBe("/s/t1.jsonl");
		expect(tasks.canContinue("t1")).toBe(true);
		await tasks.steer("t1", "again");
		await vi.waitFor(() => expect(created).toHaveLength(2));
		expect(created[1]!.spec.sessionFile).toBe("/s/t1.jsonl");
	});

	it("restores records: active ones become interrupted and continue from their session", async () => {
		const a = setup({ sessionFile: (t) => `/s/${t.id}.jsonl` });
		a.tasks.start(spec("a"));
		a.tasks.start(spec("b"));
		const s1 = await a.session("t1");
		await a.session("t2");
		s1.finish("done a");
		await a.finishedCount(1);
		const records = a.tasks.list().map(toRecord);

		const b = setup();
		const restored = b.tasks.restore(records, (t) => spec(t.title));
		expect(restored.map((t) => `${t.id}:${t.status}`)).toEqual(["t1:done", "t2:interrupted"]);
		expect(b.tasks.transcript("t1")[0]).toMatchObject({ text: "loaded t1" });
		// New ids continue after the restored ones.
		expect(b.tasks.start(spec("c")).id).toBe("t3");
		await b.tasks.steer("t2", "pick up where you left off");
		await vi.waitFor(() => expect(b.created.find((c) => c.id === "t2")?.spec.sessionFile).toBe("/s/t2.jsonl"));
	});

	it("uses the workspace for isolated tasks", async () => {
		const calls: string[] = [];
		const info: WorktreeInfo = { repoRoot: "/repo", path: "/wt/t1", branch: "offload/t1-a", base: "abc" };
		const workspace: WorkspaceProvider = {
			acquire: async (_t, cwd) => {
				calls.push(`acquire ${cwd}`);
				return { cwd: "/wt/t1/sub", info };
			},
			afterRun: async (_t, i) => {
				calls.push("afterRun");
				return { ...i, commits: 2 };
			},
			release: async (i) => {
				calls.push("release");
				return { ...i, removed: true };
			},
		};
		const { tasks, created, session, finished, finishedCount } = setup({ workspace });
		tasks.start(spec("a", { cwd: "/repo/sub", isolation: "worktree" }));
		const s = await session("t1");
		expect(created[0]!.spec.cwd).toBe("/wt/t1/sub");
		s.finish();
		await finishedCount(1);
		expect(finished[0]!.worktree?.commits).toBe(2);
		await tasks.shutdown();
		expect(calls).toEqual(["acquire /repo/sub", "afterRun", "release"]);
	});

	it("shutdown waits for a finishing task, reports it and releases its worktree once", async () => {
		let commit!: () => void;
		const committed = new Promise<void>((resolve) => {
			commit = resolve;
		});
		const releases: string[] = [];
		const info: WorktreeInfo = { repoRoot: "/repo", path: "/wt/t1", branch: "offload/t1-a", base: "abc" };
		const workspace: WorkspaceProvider = {
			acquire: async () => ({ cwd: "/wt/t1", info }),
			afterRun: async (_t, i) => {
				await committed;
				return { ...i, commits: 1 };
			},
			release: async (i) => {
				releases.push(i.branch);
				return { ...i, removed: true };
			},
		};
		const { tasks, session, finished } = setup({ workspace });
		const task = tasks.start(spec("a", { isolation: "worktree" }));
		tasks.start(spec("b"));
		(await session("t1")).finish();
		expect(task.status).toBe("done");
		await vi.waitFor(() => expect(task.activity).toBe("saving changes…"));

		const stopping = tasks.shutdown();
		commit();
		await stopping;
		expect(finished.map((t) => [t.id, t.status, t.worktree?.commits])).toEqual([["t1", "done", 1]]);
		expect(releases).toEqual(["offload/t1-a"]);
	});

	it("saved waits until a task that says done has committed its worktree", async () => {
		let commit!: () => void;
		const committed = new Promise<void>((resolve) => {
			commit = resolve;
		});
		const info: WorktreeInfo = { repoRoot: "/repo", path: "/wt/t1", branch: "offload/t1-a", base: "abc" };
		const workspace: WorkspaceProvider = {
			acquire: async () => ({ cwd: "/wt/t1", info }),
			afterRun: async (_t, i) => {
				await committed;
				return { ...i, commits: 1 };
			},
			release: async (i) => ({ ...i, removed: true }),
		};
		const { tasks, session } = setup({ workspace });
		const task = tasks.start(spec("a", { isolation: "worktree" }));
		(await session("t1")).finish();
		expect(task.status).toBe("done");

		let saved = false;
		const waiting = tasks.saved("t1").then(() => {
			saved = true;
		});
		await new Promise((r) => setTimeout(r, 20));
		expect(saved).toBe(false);
		commit();
		await waiting;
		expect(tasks.get("t1")?.worktree?.commits).toBe(1);
		await expect(tasks.saved("t1")).resolves.toBeUndefined();
		await expect(tasks.saved("t9")).resolves.toBeUndefined();
		await tasks.shutdown();
	});

	describe("races", () => {
		const gate = () => {
			let open!: () => void;
			const wait = new Promise<void>((resolve) => {
				open = resolve;
			});
			return { wait, open };
		};
		const slowWorkspace = (log: string[], commitMs = 60): WorkspaceProvider => {
			const info: WorktreeInfo = { repoRoot: "/repo", path: "/wt/t1", branch: "offload/t1-a", base: "abc" };
			return {
				acquire: async (_t, _cwd, existing) => {
					log.push("acquire");
					return { cwd: "/wt/t1", info: existing ? { ...existing, removed: false } : info };
				},
				afterRun: async (_t, i) => {
					await new Promise((resolve) => setTimeout(resolve, commitMs));
					log.push("commit");
					return i;
				},
				release: async (i) => {
					log.push("release start");
					await new Promise((resolve) => setTimeout(resolve, 30));
					log.push("release end");
					return { ...i, removed: true };
				},
			};
		};

		it("starts no run when the task is cancelled while its session is created", async () => {
			const creating = gate();
			const { tasks, sessions } = setup({ creating: creating.wait });
			const task = tasks.start(spec("a"));
			const cancelling = tasks.cancel("t1");
			creating.open();
			await cancelling;
			expect(task.status).toBe("cancelled");
			expect(sessions.get("t1")?.prompts).toEqual([]);
		});

		it("starts no run when shutdown comes while a session is created", async () => {
			const creating = gate();
			const { tasks, sessions } = setup({ creating: creating.wait });
			tasks.start(spec("a"));
			const stopping = tasks.shutdown();
			creating.open();
			await stopping;
			expect(sessions.get("t1")?.prompts).toEqual([]);
			expect(sessions.get("t1")?.disposed).toBe(true);
		});

		it("keeps the session of a task that is steered while it saves its changes", async () => {
			const log: string[] = [];
			const { tasks, created, session } = setup({ maxRetained: 0, workspace: slowWorkspace(log) });
			const task = tasks.start(spec("a", { isolation: "worktree" }));
			(await session("t1")).finish("first");
			await tasks.steer("t1", "also add tests");
			const s = await session("t1", 2);
			// The same session with its context, not a new one that only knows the steer.
			expect(created).toHaveLength(1);
			expect(s.prompts).toEqual(["do a", "also add tests"]);
			expect(s.disposed).toBe(false);
			expect(log).toEqual(["acquire", "commit"]);
			expect(task.runs).toBe(2);
		});

		it("delivers both of two steers that arrive while the task finishes", async () => {
			const { tasks, session } = setup({ workspace: slowWorkspace([]) });
			const task = tasks.start(spec("a", { isolation: "worktree" }));
			(await session("t1")).finish("first");
			await Promise.all([tasks.steer("t1", "one"), tasks.steer("t1", "two")]);
			const s = await session("t1", 2);
			expect(s.prompts).toEqual(["do a", "one"]);
			expect(s.steers).toEqual(["two"]);
			expect(task.runs).toBe(2);
			expect(task.status).toBe("running");
		});

		it("joins two steers into one continuation when no slot is free", async () => {
			const { tasks, session } = setup({ maxConcurrent: 1, workspace: slowWorkspace([]) });
			tasks.start(spec("a", { isolation: "worktree" }));
			tasks.start(spec("b"));
			(await session("t1")).finish("first");
			await Promise.all([tasks.steer("t1", "one"), tasks.steer("t1", "two")]);
			(await session("t2")).finish();
			const s = await session("t1", 2);
			expect(s.prompts[1]).toBe("one\n\nAdditional instruction: two");
		});

		it("waits for a release under way before it reopens the session", async () => {
			const log: string[] = [];
			const { tasks, created, session } = setup({
				maxRetained: 0,
				disposeMs: 30,
				workspace: slowWorkspace(log, 0),
				sessionFile: (t) => `/sessions/${t.id}.jsonl`,
			});
			const task = tasks.start(spec("a", { isolation: "worktree" }));
			const first = await session("t1");
			first.finish("first");
			await vi.waitFor(() => expect(log).toContain("commit"));
			await new Promise((resolve) => setTimeout(resolve, 5)); // the release has begun
			await tasks.steer("t1", "go on");
			await vi.waitFor(() => expect(created).toHaveLength(2));
			expect(log).toEqual(["acquire", "commit", "release start", "release end", "acquire"]);
			expect(first.disposed).toBe(true);
			expect(task.worktree?.removed).toBe(false);
		});

		it("continues the task when its run ended just before the steer arrived", async () => {
			const { tasks, session } = setup();
			const task = tasks.start(spec("a"));
			const s = await session("t1");
			s.steerResult = false;
			const steering = tasks.steer("t1", "one more thing");
			await new Promise((resolve) => setTimeout(resolve, 5));
			expect(task.steers).toEqual([]);
			s.finish("first");
			await steering;
			await session("t1", 2);
			expect(s.prompts).toEqual(["do a", "one more thing"]);
			expect(task.steers).toEqual(["one more thing"]);
			expect(task.runs).toBe(2);
		});

		it("gives up with a typed error when an ending run never settles", async () => {
			vi.useFakeTimers();
			try {
				const { tasks, sessions } = setup();
				tasks.start(spec("a"));
				await vi.advanceTimersByTimeAsync(1);
				sessions.get("t1")!.steerResult = false;
				const failed = tasks.steer("t1", "hello").catch((err: TaskError) => err);
				await vi.advanceTimersByTimeAsync(16_000);
				expect(await failed).toMatchObject({ code: "busy" });
			} finally {
				vi.useRealTimers();
			}
		});

		it("releases the session that finished first, not the one created first", async () => {
			const { tasks, session, finishedCount } = setup({ maxRetained: 1 });
			tasks.start(spec("a"));
			tasks.start(spec("b"));
			const [a, b] = [await session("t1"), await session("t2")];
			b.finish();
			await finishedCount(1);
			await new Promise((resolve) => setTimeout(resolve, 5));
			a.finish();
			await finishedCount(2);
			await vi.waitFor(() => expect(b.disposed).toBe(true));
			expect(a.disposed).toBe(false);
		});
	});

	it("refuses worktree isolation without a workspace provider", () => {
		const { tasks } = setup();
		expect(() => tasks.start(spec("a", { isolation: "worktree" }))).toThrow(/not available/);
	});
});
