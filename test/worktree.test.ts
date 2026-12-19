import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Task } from "../src/core/types.ts";
import { createGitWorkspace, listOffloadWorktrees, slugify, WorktreeError } from "../src/core/worktree.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const task = (id: string, title: string) => ({ id, title }) as Task;

describe("git worktree isolation", () => {
	let root: string;
	let repo: string;
	let base: string;

	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-offload-wt-")));
		repo = path.join(root, "repo");
		base = path.join(root, "worktrees");
		fs.mkdirSync(path.join(repo, "pkg"), { recursive: true });
		git(repo, "init", "-q", "-b", "main");
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		fs.writeFileSync(path.join(repo, "pkg", "a.txt"), "a\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "init");
	});
	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	it("runs a task on its own branch and keeps the commits", async () => {
		const ws = createGitWorkspace({ baseDir: base });
		const t = task("t1", "Add the B file!");
		const { cwd, info } = await ws.acquire(t, path.join(repo, "pkg"));
		expect(info.branch).toMatch(/^offload\/t1-add-the-b-file-[0-9a-f]{4}$/);
		expect(cwd).toBe(path.join(info.path, "pkg"));
		expect(fs.existsSync(path.join(cwd, "a.txt"))).toBe(true);
		expect((await listOffloadWorktrees(repo)).map((w) => w.branch)).toEqual([info.branch]);

		fs.writeFileSync(path.join(cwd, "b.txt"), "b\n");
		const after = await ws.afterRun(t, info);
		expect(after.commits).toBe(1);
		expect(after.diffstat).toContain("pkg/b.txt");
		// The main checkout is untouched.
		expect(fs.existsSync(path.join(repo, "pkg", "b.txt"))).toBe(false);

		const released = await ws.release(after);
		expect(released.removed).toBe(true);
		expect(fs.existsSync(info.path)).toBe(false);
		expect(git(repo, "branch", "--list", info.branch)).toContain(info.branch);
		expect(git(repo, "show", `${info.branch}:pkg/b.txt`)).toBe("b");
	});

	it("reuses the branch to continue, and deletes branches without commits", async () => {
		const ws = createGitWorkspace({ baseDir: base });
		const t = task("t2", "noop");
		const first = await ws.acquire(t, repo);
		const released = await ws.release(await ws.afterRun(t, first.info));
		expect(released.commits).toBe(0);
		expect(git(repo, "branch", "--list", first.info.branch)).toBe("");

		const t3 = task("t3", "continue me");
		const a = await ws.acquire(t3, repo);
		fs.writeFileSync(path.join(a.cwd, "c.txt"), "c\n");
		const kept = await ws.release(await ws.afterRun(t3, a.info));
		const again = await ws.acquire(t3, repo, kept);
		expect(again.info.branch).toBe(a.info.branch);
		expect(fs.existsSync(path.join(again.cwd, "c.txt"))).toBe(true);
		await ws.release(again.info);
	});

	it("saves uncommitted work when released mid-run", async () => {
		const ws = createGitWorkspace({ baseDir: base });
		const t = task("t4", "interrupted");
		const { cwd, info } = await ws.acquire(t, repo);
		fs.writeFileSync(path.join(cwd, "wip.txt"), "wip\n");
		const released = await ws.release(info);
		expect(released.commits).toBe(1);
		expect(git(repo, "log", "-1", "--format=%s", info.branch)).toMatch(/work in progress/);
	});

	it("fails clearly outside a git repository", async () => {
		const ws = createGitWorkspace({ baseDir: base });
		await expect(ws.acquire(task("t5", "x"), root)).rejects.toBeInstanceOf(WorktreeError);
	});

	it("slugifies titles", () => {
		expect(slugify("  Fix: the Ümlaut/Bug!!  ")).toBe("fix-the-umlaut-bug");
		expect(slugify("")).toBe("task");
	});
});
