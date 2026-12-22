/** Tasks of the durable engine in their own git worktree. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ctx, openHarness, say, use, waitFor } from "./helpers.ts";

const folder = () => mkdtempSync(path.join(os.tmpdir(), "offload-worktrees-"));

function repository(): string {
	const dir = folder();
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });
	git("init", "-q", "-b", "main");
	writeFileSync(path.join(dir, "a.txt"), "a\n");
	git("add", ".");
	git("commit", "-qm", "init");
	return dir;
}

// Many git calls: slow on a busy machine.
describe("worktrees", { timeout: 90_000 }, () => {
	it("works on its own branch and leaves the checkout alone", async () => {
		const cwd = repository();
		const h = await openHarness({
			cwd,
			child: ({ text }) =>
				text.includes("made it") ? say("done") : use(["bash", { command: "echo b > b.txt; pwd; echo made it" }]),
		});
		await h.start({ task: "x", isolation: "worktree", verify: "test -f b.txt" });
		const task = await h.until("t1", "done");
		expect(task.worktree).toMatchObject({ commits: 1 });
		expect(task.verify?.ok).toBe(true);
		expect(existsSync(path.join(cwd, "b.txt"))).toBe(false);
		expect(readFileSync(path.join(task.worktree!.path, "b.txt"), "utf8")).toBe("b\n");
		const child = h.requests.find((r) => r.who === "child")!;
		expect(child.system).toContain(task.worktree!.branch);
		const report = (await h.mainTexts()).find((t) => t.startsWith("[offload] Task t1"))!;
		expect(report).toContain(`git merge ${task.worktree!.branch}`);
		expect(report).not.toContain("/offload apply");
	});

	it("removes old worktrees and brings one back when its task continues", async () => {
		const cwd = repository();
		const h = await openHarness({
			cwd,
			config: { maxRetained: 0 },
			child: ({ text }) => {
				if (text.includes("again"))
					return text.includes("found b")
						? say("still there")
						: use(["bash", { command: "cat b.txt && echo found b" }]);
				return text.includes("made it") ? say("done") : use(["bash", { command: "echo b > b.txt; echo made it" }]);
			},
		});
		await h.start({ task: "x", isolation: "worktree" });
		const done = await h.until("t1", "done");
		await waitFor(async () => (await h.tasks.get("t1", ctx)).worktree?.removed, "the release");
		expect(existsSync(done.worktree!.path)).toBe(false);
		await h.tasks.steer("t1", "again", ctx);
		expect((await h.until("t1", "done")).resultText).toBe("still there");
	});

	it("fails the task when there is no repository", async () => {
		const h = await openHarness({ cwd: folder() });
		await h.start({ task: "x", isolation: "worktree" });
		expect((await h.until("t1", "failed")).error).toMatch(/git repository/i);
	});
});
