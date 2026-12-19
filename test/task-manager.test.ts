import { describe, expect, it, vi } from "vitest";
import { TaskError, TaskManager, toRecord, WRAP_UP_MESSAGE } from "../src/core/task-manager.ts";
import type {
	SubagentEvent,
	SubagentHandle,
	Task,
	TaskSpec,
	UsageReport,
	WorkspaceProvider,
	WorktreeInfo,
} from "../src/core/types.ts";

/** A fake subagent the test drives by hand. */
class FakeSession implements SubagentHandle {
	prompts: string[] = [];
	steers: string[] = [];
	aborted = 0;
	disposed = false;
	promptError?: Error;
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
		this.steers.push(text);
	}
	async abort() {
		this.aborted++;
		this.emit({ type: "settled", aborted: true });
	}
	dispose() {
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
}

function setup(opts: SetupOptions = {}) {
	const sessions = new Map<string, FakeSession>();
	const created: { id: string; spec: TaskSpec }[] = [];
	const tasks = new TaskManager({
		maxConcurrent: opts.maxConcurrent,
		maxRetained: opts.maxRetained,
		workspace: opts.workspace,
		loadTranscript: (task) => [{ kind: "assistant", text: `loaded ${task.id}`, at: 0 }],
		createSession: async (task, spec, emit) => {
			if (opts.failCreate) throw new Error("no model");
			created.push({ id: task.id, spec });
			const s = new FakeSession(emit, spec, opts.sessionFile?.(task));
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
		expect(finished[0]!.usage).toEqual({ input: 15, output: 5, cost: 0.01 });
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

	it("aborts a run that exceeds its timeout", async () => {
		vi.useFakeTimers();
		try {
			const { tasks, sessions } = setup();
			tasks.start(spec("a", { timeoutMs: 60_000 }));
			await vi.waitFor(() => expect(sessions.get("t1")?.prompts.length).toBe(1));
			vi.advanceTimersByTime(60_001);
			await vi.waitFor(() => expect(tasks.get("t1")!.status).toBe("failed"));
			expect(tasks.get("t1")!.error).toMatch(/timed out/);
		} finally {
			vi.useRealTimers();
		}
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

	it("refuses worktree isolation without a workspace provider", () => {
		const { tasks } = setup();
		expect(() => tasks.start(spec("a", { isolation: "worktree" }))).toThrow(/not available/);
	});
});
