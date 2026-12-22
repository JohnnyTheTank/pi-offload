/** What the engine does when something outside its control happens to a run. */
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ctx, openHarness, say, use, waitFor } from "./helpers.ts";

const folder = () => mkdtempSync(path.join(os.tmpdir(), "offload-faults-"));
const hang = () => use(["bash", { command: "sleep 30" }]);

describe("faults", () => {
	it("a run the host aborts is cancelled, and the next task starts", async () => {
		const h = await openHarness({
			cwd: folder(),
			config: { maxConcurrent: 1 },
			child: ({ text }) => (text.includes("second") ? say("fine") : hang()),
		});
		await h.start({ task: "first" });
		await h.start({ task: "second" });
		await waitFor(async () => (await h.tasks.get("t1", ctx)).toolCalls === 1, "the tool call");
		const board = await h.harness.snapshot(h.offload.BoardDoc, h.root.id, ctx);
		await h.harness.abortTask(board!.tasks.t1!.run!, ctx);
		expect(await h.until("t1", "cancelled")).toMatchObject({ cancelledBy: "user" });
		expect((await h.until("t2", "done")).resultText).toBe("fine");
	});

	it("a subagent the user stops in its own conversation counts as cancelled", async () => {
		const h = await openHarness({ cwd: folder(), child: hang });
		await h.start({ task: "x" });
		await waitFor(async () => (await h.tasks.get("t1", ctx)).toolCalls === 1, "the tool call");
		const child = await h.harness.conversation((await h.tasks.child("t1", ctx))!, ctx);
		await child!.abort(ctx);
		expect((await h.until("t1", "cancelled")).cancelledBy).toBe("user");
	});

	it("stopping the main agent leaves its tasks alone", async () => {
		const h = await openHarness({
			cwd: folder(),
			main: ({ text }) => (text.includes("[offload]") ? say("thanks") : hang()),
			child: ({ text }) => (text.includes("slept") ? say("done") : use(["bash", { command: "sleep 0.3; echo slept" }])),
		});
		await h.start({ task: "x" });
		await h.root.submit({ type: "input", content: "go" }, ctx);
		await waitFor(() => h.requests.some((r) => r.who === "main"), "the main agent");
		await h.root.abort(ctx);
		expect((await h.until("t1", "done")).resultText).toBe("done");
		await waitFor(async () => (await h.mainTexts()).includes("thanks"), "the answer to the result");
	});

	it("goes on when the user writes to the subagent directly", async () => {
		const h = await openHarness({
			cwd: folder(),
			child: async ({ text }) => {
				if (text.includes("from the user")) return say("answered both");
				return text.includes("slept") ? say("done") : use(["bash", { command: "sleep 0.2; echo slept" }]);
			},
		});
		await h.start({ task: "x" });
		await waitFor(async () => (await h.tasks.get("t1", ctx)).toolCalls === 1, "the tool call");
		const child = await h.harness.conversation((await h.tasks.child("t1", ctx))!, ctx);
		await child!.submit({ type: "input", content: "from the user", whenBusy: "followUp" }, ctx);
		expect((await h.until("t1", "done")).resultText).toBe("answered both");
	});

	it("frees the slot of a run that is gone", async () => {
		const h = await openHarness({ cwd: folder(), config: { maxConcurrent: 1 } });
		await h.start({ task: "x" });
		await h.until("t1", "done");
		await h.harness.commit(async (tx) => {
			const { task } = (await tx.doc(h.offload.BoardDoc, h.root.id)).tasks.t1!;
			task.status = "running";
		}, ctx);
		expect((await h.tasks.get("t1", ctx)).status).toBe("interrupted");
	});

	it("cancels all, and lists what was active", async () => {
		const h = await openHarness({
			cwd: folder(),
			config: { maxConcurrent: 2 },
			main: ({ text }) => (text.includes("Cancelled t1") ? say("stopped") : use(["task_cancel", { id: "all" }])),
			child: hang,
		});
		for (const task of ["a", "b", "c"]) await h.start({ task });
		await h.ask("stop everything");
		expect((await h.tasks.list(ctx)).map((t) => t.status)).toEqual(["cancelled", "cancelled", "cancelled"]);
		expect((await h.mainTexts()).some((t) => t.includes("Cancelled t1, t2, t3."))).toBe(true);
	});

	it("writes a long result to a file", async () => {
		const h = await openHarness({
			cwd: folder(),
			config: { resultMaxChars: 500 },
			child: () => say("long ".repeat(400)),
		});
		await h.start({ task: "x" });
		const task = await h.until("t1", "done");
		expect(task.resultFile).toContain("pi-offload/results/t1-");
		expect(task.resultText!.length).toBeLessThan(600);
	});
});
