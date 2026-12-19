import { describe, expect, it, vi } from "vitest";
import { type SubagentEvent, type SubagentHandle, type Task, TaskManager } from "../src/task-manager.ts";

/** A fake subagent the test drives by hand. */
class FakeSession implements SubagentHandle {
	prompts: string[] = [];
	steers: string[] = [];
	aborted = 0;
	disposed = false;
	promptError?: Error;
	constructor(readonly emit: (e: SubagentEvent) => void) {}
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
}

function setup(opts: { maxConcurrent?: number; maxRetained?: number; failCreate?: boolean } = {}) {
	const sessions = new Map<string, FakeSession>();
	const tasks = new TaskManager({
		maxConcurrent: opts.maxConcurrent,
		maxRetained: opts.maxRetained,
		createSession: async (task, _spec, emit) => {
			if (opts.failCreate) throw new Error("no model");
			const s = new FakeSession(emit);
			sessions.set(task.id, s);
			return s;
		},
	});
	const finished: Task[] = [];
	tasks.on("finished", (t) => finished.push({ ...t }));
	const session = async (id: string) => {
		await vi.waitFor(() => expect(sessions.get(id)?.prompts.length).toBeGreaterThan(0));
		return sessions.get(id)!;
	};
	return { tasks, sessions, finished, session };
}

const spec = (title: string) => ({ title, prompt: `do ${title}`, cwd: "/tmp" });

describe("TaskManager", () => {
	it("starts, reports activity and finishes", async () => {
		const { tasks, finished, session } = setup();
		const t = tasks.start(spec("a"));
		expect(t.id).toBe("t1");
		expect(t.status).toBe("running");
		const s = await session("t1");
		expect(s.prompts).toEqual(["do a"]);

		s.emit({ type: "tool", name: "bash", summary: "npm test" });
		s.emit({ type: "turn", usage: { input: 10, output: 5, cost: 0.01 } });
		expect(tasks.get("t1")!.activity).toBe("bash npm test");
		expect(tasks.get("1")!.toolCalls).toBe(1);

		s.finish("result!");
		expect(tasks.get("t1")!.status).toBe("done");
		expect(finished).toHaveLength(1);
		expect(finished[0]!.resultText).toBe("result!");
		expect(finished[0]!.usage).toEqual({ input: 10, output: 5, cost: 0.01 });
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

	it("steers a running task, continues a finished one", async () => {
		const { tasks, finished, session } = setup();
		tasks.start(spec("a"));
		const s = await session("t1");
		await tasks.steer("t1", "use pnpm");
		expect(s.steers).toEqual(["use pnpm"]);

		s.finish("first");
		await tasks.steer("t1", "now also lint");
		expect(tasks.get("t1")!.status).toBe("running");
		expect(s.prompts).toEqual(["do a", "now also lint"]);
		s.finish("second");
		expect(finished.map((f) => f.resultText)).toEqual(["first", "second"]);
		expect(tasks.get("t1")!.runs).toBe(2);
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

	it("cancels running and queued tasks", async () => {
		const { tasks, finished, session } = setup({ maxConcurrent: 1 });
		tasks.start(spec("a"));
		tasks.start(spec("b"));
		const s = await session("t1");
		await tasks.cancel("t2", "agent");
		expect(tasks.get("t2")!.status).toBe("cancelled");
		await tasks.cancel("t1", "user");
		expect(s.aborted).toBe(1);
		expect(tasks.get("t1")!.status).toBe("cancelled");
		expect(tasks.get("t1")!.cancelledBy).toBe("user");
		expect(finished.map((f) => `${f.id}:${f.status}:${f.cancelledBy}`)).toEqual(["t2:cancelled:agent", "t1:cancelled:user"]);
	});

	it("fails when the session cannot be created or the prompt is rejected", async () => {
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

	it("releases sessions of old finished tasks and disposes all on shutdown", async () => {
		const { tasks, sessions, session } = setup({ maxRetained: 1 });
		tasks.start(spec("a"));
		tasks.start(spec("b"));
		(await session("t1")).finish();
		(await session("t2")).finish();
		expect(sessions.get("t1")!.disposed).toBe(true);
		expect(sessions.get("t2")!.disposed).toBe(false);
		await expect(tasks.steer("t1", "more")).rejects.toThrow(/released/);

		tasks.start(spec("c"));
		const s3 = await session("t3");
		await tasks.shutdown();
		expect(s3.aborted).toBe(1);
		expect(s3.disposed).toBe(true);
		expect(tasks.list()).toEqual([]);
	});
});
