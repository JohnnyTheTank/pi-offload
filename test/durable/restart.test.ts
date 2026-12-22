/** The process ends at any moment; the next one goes on with the tasks. */
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ctx, openHarness, type Setup, say, sleep, use, waitFor } from "./helpers.ts";

const folder = () => mkdtempSync(path.join(os.tmpdir(), "offload-restart-"));

const main: Setup["main"] = ({ text }) => {
	if (text.includes("[offload] Task t1")) return say("All done.");
	if (text.includes("Task t1 started") || text.includes("interrupted")) return say("On it.");
	return use(["delegate", { title: "Two steps", task: "Do two steps", verify: "test -f second" }]);
};
const child: Setup["child"] = ({ text }) => {
	if (text.includes("Fix the cause"))
		return text.includes("made it") ? say("fixed") : use(["bash", { command: "touch second; echo made it" }]);
	return text.includes("step one") ? say("draft") : use(["bash", { command: "echo step one" }]);
};

describe("restart", () => {
	it.each([5, 15, 30, 60, 100, 160])("goes on after the process ended %i ms into the work", async (ms) => {
		const cwd = folder();
		const file = path.join(cwd, "session.sqlite");
		const setup = { cwd, main, child };
		const first = await openHarness({ ...setup, storage: await openNodeSqliteStorage(file) });
		void first.ask("go").catch(() => {});
		await waitFor(async () => (await first.tasks.list(ctx)).length === 1, "the task");
		await sleep(ms);
		await first.close();

		const second = await openHarness({ ...setup, storage: await openNodeSqliteStorage(file) });
		const task = await second.until("t1", "done");
		expect(task).toMatchObject({ resultText: "fixed", verify: { ok: true, fixRuns: 1 }, runs: 2 });
		await waitFor(async () => (await second.mainTexts()).includes("All done."), "the main agent's answer");
		const results = (await second.mainTexts()).filter((t) => t.startsWith("[offload] Task t1"));
		expect(results).toHaveLength(1);
		expect(await second.tasks.list(ctx)).toHaveLength(1);
		expect(second.reports).toEqual([]);
	});

	it("does not count the time while nothing ran", async () => {
		const cwd = folder();
		const file = path.join(cwd, "session.sqlite");
		const setup: Setup = {
			cwd,
			config: { timeoutMinutes: 0.5, stallIdleMinutes: 0.5, stallToolMinutes: 0.5 },
			child: ({ text }) => {
				if (!text.includes("interrupted")) return use(["bash", { command: "sleep 30" }]);
				return text.includes("went on") ? say("finished") : use(["bash", { command: "sleep 0.2; echo went on" }]);
			},
		};
		const first = await openHarness({ ...setup, storage: await openNodeSqliteStorage(file) });
		await first.start({ task: "x" });
		await waitFor(async () => (await first.tasks.get("t1", ctx)).activity?.startsWith("bash"), "the command");
		await first.close();
		// An hour later.
		const real = Date.now;
		vi.spyOn(Date, "now").mockImplementation(() => real() + 3_600_000);
		onTestFinished(() => void vi.restoreAllMocks());
		const second = await openHarness({ ...setup, storage: await openNodeSqliteStorage(file) });
		const task = await second.until("t1", "done");
		expect(task.resultText).toBe("finished");
		expect(task.wrappedUp).toBeUndefined();
		expect((await second.mainTexts()).filter((t) => /may be stuck|no progress/.test(t))).toEqual([]);
	});

	it("keeps finished tasks, and continues them after a restart", async () => {
		const cwd = folder();
		const file = path.join(cwd, "session.sqlite");
		const setup: Setup = { cwd, child: ({ text }) => say(text.includes("and more") ? "more" : "first") };
		const first = await openHarness({ ...setup, storage: await openNodeSqliteStorage(file) });
		await first.start({ task: "begin" });
		await first.until("t1", "done");
		await first.close();
		const second = await openHarness({ ...setup, storage: await openNodeSqliteStorage(file) });
		await second.tasks.steer("t1", "and more", ctx);
		expect(await second.until("t1", "done")).toMatchObject({ runs: 2, resultText: "more" });
		expect(second.requests.find((r) => r.who === "child")!.text).toContain("begin");
	});
});
