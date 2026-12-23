/** Checks, limits and stalls of the durable engine. */
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ctx, openHarness, say, use, waitFor } from "./helpers.ts";

const folder = () => mkdtempSync(path.join(os.tmpdir(), "offload-limits-"));

describe("limits", () => {
	it("a failed check goes back to the subagent; the last outcome is reported", async () => {
		const cwd = folder();
		const h = await openHarness({
			cwd,
			child: ({ text }) => say(text.includes("Fix the cause") ? "tried" : "claimed"),
		});
		await h.start({ task: "x", verify: "echo broken; exit 3" });
		const task = await h.until("t1", "done");
		expect(task).toMatchObject({ runs: 2, resultText: "tried", verify: { ok: false, exitCode: 3, fixRuns: 1 } });
		expect((await h.mainTexts()).join("\n")).toContain("failed (exit 3) after 1 fix run");
	});

	it("cancels while the check runs", async () => {
		const h = await openHarness({ cwd: folder(), child: () => say("done") });
		await h.start({ task: "x", verify: "sleep 30" });
		await waitFor(async () => (await h.tasks.get("t1", ctx)).activity?.startsWith("verifying"), "the check");
		expect((await h.tasks.cancel("t1", "agent", ctx)).status).toBe("cancelled");
	});

	it("a message during the check continues the task after the report", async () => {
		const h = await openHarness({
			cwd: folder(),
			child: ({ text }) => say(text.includes("one more") ? "second" : "first"),
		});
		await h.start({ task: "x", verify: "sleep 0.3" });
		await waitFor(async () => (await h.tasks.get("t1", ctx)).activity?.startsWith("verifying"), "the check");
		await h.tasks.steer("t1", "one more", ctx);
		await waitFor(async () => (await h.tasks.get("t1", ctx)).resultText === "second", "the second result");
		expect((await h.until("t1", "done")).runs).toBe(2);
	});

	it("asks to wrap up at the turn limit", async () => {
		const h = await openHarness({
			cwd: folder(),
			config: { maxTurns: 2 },
			child: ({ text }) =>
				text.includes("reached your turn limit") ? say("partial report") : use(["bash", { command: "true" }]),
		});
		await h.start({ task: "x" });
		expect(await h.until("t1", "done")).toMatchObject({ wrappedUp: "turns", turns: 3, resultText: "partial report" });
	});

	it("ends a run that goes on after the wrap-up request", async () => {
		const h = await openHarness({
			cwd: folder(),
			config: { maxTurns: 2, graceTurns: 1 },
			child: () => use(["bash", { command: "true" }]),
		});
		await h.start({ task: "x" });
		const task = await h.until("t1", "failed");
		expect(task.error).toContain("turn limit of 2 turns");
		expect(task.turns).toBe(3);
	});

	it("asks to wrap up at the time limit", async () => {
		const h = await openHarness({
			cwd: folder(),
			config: { timeoutMinutes: 0.15 / 60 },
			child: ({ text }) =>
				text.includes("reached your time limit") ? say("so far") : use(["bash", { command: "sleep 0.4" }]),
		});
		await h.start({ task: "x" });
		expect(await h.until("t1", "done")).toMatchObject({ wrappedUp: "time", resultText: "so far" });
	});

	it("stops a run that does not end within the grace time; it can be continued", async () => {
		const h = await openHarness({
			cwd: folder(),
			config: { timeoutMinutes: 0.1 / 60 },
			timing: { timeGraceMs: 100 },
			child: ({ text }) => (text.includes("go on") ? say("finished") : use(["bash", { command: "sleep 30" }])),
		});
		await h.start({ task: "x" });
		expect((await h.until("t1", "interrupted")).error).toContain("time limit");
		await h.tasks.steer("t1", "go on", ctx);
		expect((await h.until("t1", "done")).resultText).toBe("finished");
	});

	it("tells the main agent once about a tool call that hangs", async () => {
		const h = await openHarness({
			cwd: folder(),
			config: { stallToolMinutes: 0.1 / 60 },
			child: ({ text }) => (text.includes("slow") ? say("ok") : use(["bash", { command: "sleep 0.6; echo slow" }])),
		});
		await h.start({ task: "x" });
		await h.until("t1", "done");
		const notices = (await h.mainTexts()).filter((t) => t.includes("may be stuck"));
		expect(notices).toEqual([expect.stringContaining("bash sleep 0.6; echo slow")]);
	});

	it("tells the main agent when a subagent repeats itself without progress", async () => {
		const h = await openHarness({
			cwd: folder(),
			// The first call is progress. On a busy machine it can take a while, and a stretch without progress
			// before it would be reported on its own: keep the limit well above that, and the repeats above the limit.
			config: { stallIdleMinutes: 2 / 60, maxTurns: 12 },
			child: ({ text }) => (text.includes("turn limit") ? say("ok") : use(["bash", { command: "sleep 0.3" }])),
		});
		await h.start({ task: "x" });
		await h.until("t1", "done");
		expect((await h.mainTexts()).filter((t) => t.includes("no progress"))).toHaveLength(1);
	});
});
