import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ctx, openHarness, say, sleep, use, waitFor } from "./helpers.ts";

let cwd: string;
beforeEach(() => {
	cwd = mkdtempSync(path.join(os.tmpdir(), "offload-durable-"));
});

describe("durable tasks", () => {
	it("the main agent delegates, stays free, and gets the result as a message", async () => {
		const h = await openHarness({
			cwd,
			main: ({ text }) => {
				if (text.includes("[offload] Task t1")) return say("The task is done.");
				if (text.includes("Task t1 started")) return say("On it.");
				return use(["delegate", { title: "Count", task: "Count the files" }]);
			},
			child: () => say("There are 3 files."),
		});
		await h.ask("count files");
		const task = await h.until("t1", "done");
		expect(task).toMatchObject({ title: "Count", runs: 1, turns: 1, resultText: "There are 3 files." });
		expect(task.readAt).toBeTypeOf("number");
		await waitFor(async () => (await h.mainTexts()).includes("The task is done."), "the main agent's answer");
		const texts = await h.mainTexts();
		expect(texts.find((t) => t.startsWith("[offload]"))).toContain('Task t1 "Count" done');
		expect(texts.find((t) => t.startsWith("[offload]"))).toContain("There are 3 files.");
		expect(h.reports).toEqual([]);
	});

	it("gives each agent its own tools and prompt", async () => {
		const h = await openHarness({ cwd });
		await h.ask("hi");
		await h.start({ task: "look around" });
		await h.until("t1", "done");
		const main = h.requests.find((r) => r.who === "main")!;
		expect(main.tools).toEqual(
			expect.arrayContaining(["delegate", "task_status", "task_steer", "task_cancel", "scratchpad_write"]),
		);
		expect(main.tools).not.toContain("watch");
		expect(main.tools).not.toContain("ask_question");
		const child = h.requests.find((r) => r.who === "child")!;
		expect(child.tools).toEqual(expect.arrayContaining(["bash", "read", "watch", "ask_question", "scratchpad_write"]));
		expect(child.tools).not.toContain("task_status");
	});

	it("runs at most maxConcurrent tasks and starts the next when one ends", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const h = await openHarness({
			cwd,
			config: { maxConcurrent: 1 },
			child: async ({ text }) => {
				if (text.includes("first")) await gate;
				return say("done");
			},
		});
		await h.start({ task: "first" });
		await h.start({ task: "second" });
		await sleep(50);
		expect((await h.tasks.list(ctx)).map((t) => t.status)).toEqual(["running", "queued"]);
		release();
		await h.until("t2", "done");
		expect((await h.tasks.list(ctx)).map((t) => t.status)).toEqual(["done", "done"]);
	});

	it("steers a running task, and continues a finished one with its context", async () => {
		const h = await openHarness({
			cwd,
			child: ({ text }) => {
				if (text.includes("third")) return say("answer three");
				if (text.includes("second")) return say("answer two");
				return use(["bash", { command: "sleep 0.3" }]);
			},
		});
		await h.start({ task: "first" });
		await waitFor(async () => (await h.tasks.get("t1", ctx)).toolCalls === 1, "the tool call");
		expect((await h.tasks.steer("t1", "second", ctx)).before).toBe("running");
		expect((await h.until("t1", "done")).resultText).toBe("answer two");
		expect((await h.tasks.steer("t1", "third", ctx)).before).toBe("done");
		const task = await h.until("t1", "done");
		expect(task).toMatchObject({ runs: 2, resultText: "answer three", steers: ["second", "third"] });
		const last = h.requests.at(-1)!;
		expect(h.requests.filter((r) => r.who === "child").at(-1)!.text).toContain("first");
		expect(last).toBeDefined();
	});

	it("cancels a running and a queued task", async () => {
		const h = await openHarness({
			cwd,
			config: { maxConcurrent: 1 },
			child: () => use(["bash", { command: "sleep 30" }]),
		});
		await h.start({ task: "one" });
		await h.start({ task: "two" });
		await waitFor(async () => (await h.tasks.get("t1", ctx)).toolCalls === 1, "the tool call");
		expect(await h.tasks.cancel("t2", "agent", ctx)).toMatchObject({ status: "cancelled", cancelledBy: "agent" });
		expect(await h.tasks.cancel("t1", "user", ctx)).toMatchObject({ status: "cancelled", cancelledBy: "user" });
		expect((await h.mainTexts()).filter((t) => t.includes("[offload]"))).toEqual([
			expect.stringContaining("Cancelled by the user"),
		]);
	});

	it("reports a model error as a failed task", async () => {
		const h = await openHarness({
			cwd,
			child: () => say("", { stopReason: "error", errorMessage: "400 bad request" }),
		});
		await h.start({ task: "x" });
		const task = await h.until("t1", "failed");
		expect(task.error).toContain("bad request");
	});
});
