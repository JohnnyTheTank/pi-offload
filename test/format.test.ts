import { describe, expect, it } from "vitest";
import {
	formatCost,
	formatDuration,
	formatTaskList,
	formatTokens,
	oneLine,
	resultMessage,
	taskDetail,
	taskLine,
	truncate,
	usageLine,
} from "../src/core/format.ts";
import type { Task } from "../src/core/types.ts";

const task = (extra: Partial<Task> = {}): Task => ({
	id: "t1",
	title: "Fix the build",
	prompt: "fix it",
	cwd: "/repo",
	status: "done",
	createdAt: 0,
	startedAt: 1000,
	endedAt: 76_000,
	toolCalls: 4,
	turns: 3,
	usage: { input: 12_345, output: 678, cost: 0.0123 },
	runs: 1,
	steers: [],
	...extra,
});

describe("format", () => {
	it("formats numbers", () => {
		expect([formatDuration(4_000), formatDuration(75_000), formatDuration(3_725_000)]).toEqual([
			"4s",
			"1m15s",
			"1h02m",
		]);
		expect([formatTokens(999), formatTokens(1_500), formatTokens(12_345), formatTokens(2_500_000)]).toEqual([
			"999",
			"1.5k",
			"12k",
			"2.5M",
		]);
		expect([formatCost(0), formatCost(0.004), formatCost(1.234)]).toEqual(["", "$0.0040", "$1.23"]);
	});

	it("shortens text", () => {
		expect(oneLine("a\n  b\tc", 10)).toBe("a b c");
		expect(oneLine("abcdefghijk", 5)).toBe("abcd…");
		const long = "x".repeat(200);
		expect(truncate(long, 100)).toMatch(/…\[truncated 140 chars\]$/);
		expect(truncate("short", 100)).toBe("short");
	});

	it("describes tasks", () => {
		expect(taskLine(task({ agent: "scout" }))).toBe("✓ t1 [scout] Fix the build · done 1m15s");
		expect(
			taskLine(task({ agent: "general", status: "running", endedAt: undefined, activity: "bash npm test" }), 11_000),
		).toBe("◐ t1 Fix the build · running 10s · bash npm test");
		expect(formatTaskList([])).toBe("No tasks.");
		const detail = taskDetail(task({ resultText: "All green", steers: ["use pnpm"], modelLabel: "a/b:low" }));
		expect(detail).toContain("model a/b:low");
		expect(detail).toContain("tokens 12k in / 678 out · $0.01");
		expect(detail).toContain("messages: use pnpm");
		expect(detail).toContain("All green");
	});

	it("builds result messages", () => {
		const done = resultMessage(
			task({
				resultText: "Fixed it",
				worktree: {
					repoRoot: "/r",
					path: "/w",
					branch: "offload/t1-fix",
					base: "0123456789abcdef",
					commits: 2,
					diffstat: " a | 1 +",
				},
			}),
			1000,
		);
		expect(done).toMatch(/^\[offload\] Task t1 "Fix the build" done after 1m15s \(3 turns, 4 tool calls, \$0\.01\)\./);
		expect(done).toContain("2 commit(s) on branch `offload/t1-fix`");
		expect(done).toContain("git merge offload/t1-fix");
		expect(resultMessage(task({ status: "cancelled", cancelledBy: "user" }), 100)).toContain("Cancelled by the user.");
		expect(resultMessage(task({ status: "failed", error: "boom" }), 100)).toContain("Error: boom");
		expect(resultMessage(task(), 100)).toContain("gave no final text");
		expect(resultMessage(task({ resultFile: "/tmp/r.md", resultText: "x" }), 100)).toContain("Full result: /tmp/r.md");

		expect(resultMessage(task({ resultText: "x", wrappedUp: "turns" }), 100)).toContain("reached its turn limit");
		const question = { seq: 3, text: "Tabs?", to: ["main"] };
		expect(resultMessage(task({ resultText: "x", question }), 100)).toContain("task_steer continues the task");
		expect(resultMessage(task({ resultText: "x", question }), 100, "its session was released and not saved")).toContain(
			"cannot be continued (its session was released and not saved): an answer needs a new task",
		);
		expect(usageLine(task({ usage: { input: 1200, output: 30, cacheRead: 50_000, cost: 0 } }))).toBe(
			"turns 3 · tools 4 · tokens 1.2k in (+50k cached) / 30 out",
		);
	});
});

describe("worktree summary", () => {
	it("explains branches with and without changes", () => {
		const wt = { repoRoot: "/r", path: "/wt/t1", branch: "offload/t1-x", base: "0123456789abcdef" };
		expect(resultMessage(task({ worktree: { ...wt, commits: 0 } }), 100)).toContain(
			"no changes on branch `offload/t1-x`. The branch is deleted when the task is cleaned up.",
		);
		expect(resultMessage(task({ worktree: { ...wt, commits: 1 } }), 100)).toContain("The checkout stays at /wt/t1");
		expect(resultMessage(task({ worktree: { ...wt, commits: 1, removed: true } }), 100)).not.toContain(
			"checkout stays",
		);
	});

	it("does not promise a checkout or /offload apply when pi exits with the run", () => {
		const wt = { repoRoot: "/r", path: "/wt/t1", branch: "offload/t1-x", base: "0123456789abcdef" };
		const exits = { endsWithRun: true };
		expect(resultMessage(task({ worktree: { ...wt, commits: 0 } }), 100, undefined, exits)).toContain(
			"The branch is deleted when pi exits.",
		);
		const done = resultMessage(task({ worktree: { ...wt, commits: 1 } }), 100, undefined, exits);
		expect(done).toContain("The checkout at /wt/t1 is removed when pi exits; the branch keeps the changes.");
		expect(done).toContain("`git diff 0123456789 offload/t1-x | git apply`");
		expect(done).not.toContain("/offload apply");
		expect(done).not.toContain("checkout stays");
		const snap = resultMessage(task({ worktree: { ...wt, commits: 1, snapshot: true } }), 100, undefined, exits);
		expect(snap).toContain(
			"To bring the changes into the checkout, apply them with `git diff 0123456789 offload/t1-x | git apply`.",
		);
		expect(snap).not.toContain("/offload apply");
		expect(resultMessage(task({ worktree: { ...wt, commits: 1, snapshot: true } }), 100)).toContain(
			"the user runs `/offload apply t1`",
		);
	});
});
