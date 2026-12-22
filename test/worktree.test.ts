import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Task } from "../src/core/types.ts";
import {
	applyWorktree,
	createGitWorkspace,
	listOffloadWorktrees,
	slugify,
	WorktreeError,
} from "../src/core/worktree.ts";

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

	it("starts from uncommitted changes without touching the user's index, and applies only the task's work", async () => {
		fs.writeFileSync(path.join(repo, "pkg", "a.txt"), "a changed\n"); // modified, unstaged
		fs.writeFileSync(path.join(repo, "staged.txt"), "staged\n");
		git(repo, "add", "staged.txt"); // staged
		fs.writeFileSync(path.join(repo, "new.txt"), "untracked\n"); // untracked
		fs.writeFileSync(path.join(repo, ".gitignore"), "secret.env\n");
		fs.writeFileSync(path.join(repo, "secret.env"), "KEY=1\n"); // ignored
		const statusBefore = git(repo, "status", "--porcelain");
		const stashBefore = git(repo, "stash", "list");
		const headBefore = git(repo, "rev-parse", "HEAD");

		const ws = createGitWorkspace({ baseDir: base });
		const t = task("t5", "Use the changes");
		const { cwd, info } = await ws.acquire(t, repo);
		expect(info.snapshot).toBe(true);
		expect(info.base).not.toBe(headBefore);
		expect(git(repo, "rev-parse", `${info.base}^`)).toBe(headBefore);
		expect(fs.readFileSync(path.join(cwd, "pkg", "a.txt"), "utf8")).toBe("a changed\n");
		expect(fs.readFileSync(path.join(cwd, "staged.txt"), "utf8")).toBe("staged\n");
		expect(fs.readFileSync(path.join(cwd, "new.txt"), "utf8")).toBe("untracked\n");
		expect(fs.existsSync(path.join(cwd, "secret.env"))).toBe(false);
		// The user's checkout, index, stash and branch are as they were.
		expect(git(repo, "status", "--porcelain")).toBe(statusBefore);
		expect(git(repo, "stash", "list")).toBe(stashBefore);
		expect(git(repo, "rev-parse", "HEAD")).toBe(headBefore);

		fs.writeFileSync(path.join(cwd, "new.txt"), "untracked\nplus the task\n");
		fs.writeFileSync(path.join(cwd, "task.txt"), "from the task\n");
		const after = await ws.afterRun(t, info);
		expect(after.diffstat).not.toContain("a.txt"); // the snapshot is not the task's work

		expect(await applyWorktree(after)).toEqual({ files: ["new.txt", "task.txt"] });
		expect(fs.readFileSync(path.join(repo, "new.txt"), "utf8")).toBe("untracked\nplus the task\n");
		expect(fs.readFileSync(path.join(repo, "task.txt"), "utf8")).toBe("from the task\n");
		expect(fs.readFileSync(path.join(repo, "pkg", "a.txt"), "utf8")).toBe("a changed\n");
		expect(git(repo, "rev-parse", "HEAD")).toBe(headBefore);
		expect(git(repo, "diff", "--cached", "--name-only")).toBe("staged.txt"); // index as before
	});

	it("applies nothing when the task's changes do not fit the checkout", async () => {
		const ws = createGitWorkspace({ baseDir: base });
		const t = task("t6", "Edit a");
		const { cwd, info } = await ws.acquire(t, repo);
		expect(info.snapshot).toBeUndefined();
		fs.writeFileSync(path.join(cwd, "pkg", "a.txt"), "a from the task\n");
		fs.writeFileSync(path.join(cwd, "other.txt"), "other\n");
		const after = await ws.afterRun(t, info);
		fs.writeFileSync(path.join(repo, "pkg", "a.txt"), "a from the user\n");
		await expect(applyWorktree(after)).rejects.toThrow(
			/do not apply cleanly, so nothing was changed[\s\S]*git apply --3way/,
		);
		expect(fs.existsSync(path.join(repo, "other.txt"))).toBe(false);
		expect(fs.readFileSync(path.join(repo, "pkg", "a.txt"), "utf8")).toBe("a from the user\n");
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

	it("finds the task's directory behind a symbolic link", async () => {
		fs.symlinkSync(repo, path.join(root, "link"));
		const { cwd, info } = await createGitWorkspace({ baseDir: base }).acquire(
			task("t1", "Link"),
			path.join(root, "link", "pkg"),
		);
		expect(cwd).toBe(path.join(info.path, "pkg"));
	});

	it("with a fixed suffix, a second attempt gets the worktree of the first", async () => {
		fs.writeFileSync(path.join(repo, "pkg", "new.txt"), "uncommitted\n");
		const ws = createGitWorkspace({ baseDir: base, suffix: () => "abcd" });
		const first = await ws.acquire(task("t1", "Again"), repo);
		expect(first.info).toMatchObject({ branch: "offload/t1-again-abcd", snapshot: true });
		expect(await ws.acquire(task("t1", "Again"), repo)).toEqual(first);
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
