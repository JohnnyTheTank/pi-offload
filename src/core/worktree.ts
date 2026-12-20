/**
 * Git worktree isolation: each isolated task works in its own worktree on its own branch, so
 * parallel writers cannot collide. Changes are committed to the branch when a run ends; the
 * worktree directory is removed when the session is released, the branch only if it has no commits.
 * A checkout with uncommitted changes is snapshotted first, so the task starts from what the user sees.
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Task, WorkspaceProvider, WorktreeInfo } from "./types.ts";

export const BRANCH_PREFIX = "offload/";

export class WorktreeError extends Error {
	override name = "WorktreeError";
}

export interface GitResult {
	stdout: string;
	stderr: string;
	code: number;
}

export function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<GitResult> {
	return new Promise((resolve) => {
		execFile(
			"git",
			args,
			{ cwd, maxBuffer: 16 * 1024 * 1024, env: env ? { ...process.env, ...env } : process.env },
			(error, stdout, stderr) => {
				const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
				resolve({ stdout: String(stdout), stderr: String(stderr) || (error && code !== 0 ? error.message : ""), code });
			},
		);
	});
}

async function gitOk(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
	const r = await git(cwd, args, env);
	if (r.code !== 0) throw new WorktreeError(`git ${args.join(" ")} failed: ${r.stderr.trim() || `exit ${r.code}`}`);
	return r.stdout.trim();
}

/** Without a configured identity, git refuses to commit; pi-offload's commits use its own then. */
const FALLBACK_IDENTITY = ["-c", "user.name=pi-offload", "-c", "user.email=pi-offload@localhost"];

/**
 * A commit on top of HEAD with the checkout's uncommitted changes, untracked files included and
 * ignored files left out, or undefined for a clean checkout. It is built in a temporary index (a copy
 * of the real one, for its file stat cache), so the user's index, stash and branch stay untouched.
 */
export async function snapshotCommit(repoRoot: string, label: string): Promise<string | undefined> {
	const status = await git(repoRoot, ["status", "--porcelain", "--untracked-files=all"]);
	if (status.code !== 0 || !status.stdout.trim()) return undefined;
	const dir = await mkdtemp(path.join(os.tmpdir(), "pi-offload-index-"));
	try {
		const tmpIndex = path.join(dir, "index");
		const realIndex = path.resolve(repoRoot, await gitOk(repoRoot, ["rev-parse", "--git-path", "index"]));
		if (existsSync(realIndex)) await copyFile(realIndex, tmpIndex);
		const env = { GIT_INDEX_FILE: tmpIndex };
		await gitOk(repoRoot, ["add", "-A"], env);
		const tree = await gitOk(repoRoot, ["write-tree"], env);
		const args = ["commit-tree", tree, "-p", "HEAD", "-m", `offload snapshot: uncommitted changes for ${label}`];
		let r = await git(repoRoot, args);
		if (r.code !== 0 && /user\.(name|email)|identity/i.test(r.stderr))
			r = await git(repoRoot, [...FALLBACK_IDENTITY, ...args]);
		if (r.code !== 0) throw new WorktreeError(`snapshot of uncommitted changes failed: ${r.stderr.trim()}`);
		return r.stdout.trim();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/**
 * Applies a task's changes (its branch against its base) to the files of the main checkout. Only the
 * working tree changes: no commit, no index, no merge. All or nothing: if a change does not fit,
 * nothing is written and the error says how to apply it with conflict markers instead.
 */
export async function applyWorktree(info: WorktreeInfo): Promise<{ files: string[] }> {
	const names = await gitOk(info.repoRoot, ["diff", "--name-only", info.base, info.branch]);
	const files = names ? names.split("\n") : [];
	if (!files.length) throw new WorktreeError(`Branch ${info.branch} has no changes against its base`);
	const dir = await mkdtemp(path.join(os.tmpdir(), "pi-offload-apply-"));
	try {
		const patch = path.join(dir, "task.patch");
		await gitOk(info.repoRoot, ["diff", "--binary", `--output=${patch}`, info.base, info.branch]);
		const r = await git(info.repoRoot, ["apply", "--whitespace=nowarn", patch]);
		if (r.code !== 0) {
			throw new WorktreeError(
				`The changes do not apply cleanly, so nothing was changed:\n${r.stderr.trim()}\n` +
					`To apply them with conflict markers (this also stages them): git diff ${info.base.slice(0, 10)} ${info.branch} | git apply --3way`,
			);
		}
		return { files };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

export function slugify(text: string, max = 30): string {
	const slug = text
		.toLowerCase()
		.normalize("NFKD")
		.replace(/\p{M}+/gu, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, max)
		.replace(/-+$/, "");
	return slug || "task";
}

/** Directory that holds the worktrees of one repository. */
export function worktreeRoot(repoRoot: string, base = path.join(os.tmpdir(), "pi-offload-worktrees")): string {
	const hash = createHash("sha256").update(repoRoot).digest("hex").slice(0, 8);
	return path.join(base, `${path.basename(repoRoot)}-${hash}`);
}

export interface GitWorkspaceOptions {
	/** Where worktrees are created. Default: <tmp>/pi-offload-worktrees/<repo>-<hash>. */
	baseDir?: string;
	/** Run git hooks on commit. Default false: the work must be kept even if a hook fails. */
	runHooks?: boolean;
}

export function createGitWorkspace(options: GitWorkspaceOptions = {}): WorkspaceProvider {
	const commitAll = async (task: Readonly<Task>, info: WorktreeInfo, message: string): Promise<void> => {
		if (!existsSync(info.path)) return;
		await gitOk(info.path, ["add", "-A"]);
		const status = await gitOk(info.path, ["status", "--porcelain"]);
		if (!status) return;
		const args = ["commit", "-q", "-m", message];
		if (!options.runHooks) args.push("--no-verify");
		let r = await git(info.path, args);
		if (r.code !== 0 && /user\.(name|email)|identity/i.test(r.stderr)) {
			// No git identity configured: commit as pi-offload rather than lose the work.
			r = await git(info.path, [...FALLBACK_IDENTITY, ...args]);
		}
		if (r.code !== 0) throw new WorktreeError(`commit in ${info.path} failed for ${task.id}: ${r.stderr.trim()}`);
	};

	const inspect = async (info: WorktreeInfo): Promise<WorktreeInfo> => {
		const count = await git(info.repoRoot, ["rev-list", "--count", `${info.base}..${info.branch}`]);
		const commits = count.code === 0 ? Number(count.stdout.trim()) || 0 : 0;
		let diffstat: string | undefined;
		if (commits) {
			const stat = await git(info.repoRoot, ["diff", "--stat", "--stat-width=100", `${info.base}...${info.branch}`]);
			const lines = stat.stdout.trimEnd().split("\n");
			diffstat =
				lines.length > 25
					? [...lines.slice(0, 24), `… ${lines.length - 25} more`, lines.at(-1)].join("\n")
					: stat.stdout.trimEnd();
		}
		return { ...info, commits, diffstat };
	};

	return {
		async acquire(task, cwd, existing) {
			const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
			if (top.code !== 0) {
				throw new WorktreeError(`Worktree isolation needs a git repository, and ${cwd} is not inside one`);
			}
			const repoRoot = top.stdout.trim();
			const rel = path.relative(repoRoot, path.resolve(cwd));
			if (existing && !existing.removed && existsSync(existing.path)) {
				return { cwd: path.join(existing.path, rel), info: existing };
			}
			const head = await git(repoRoot, ["rev-parse", "HEAD"]);
			if (head.code !== 0) throw new WorktreeError("Worktree isolation needs at least one commit in the repository");
			// A new worktree starts from what the user sees, uncommitted changes included.
			const snapshot = existing ? undefined : await snapshotCommit(repoRoot, task.id);
			const base = existing?.base ?? snapshot ?? head.stdout.trim();
			const branch =
				existing?.branch ?? `${BRANCH_PREFIX}${task.id}-${slugify(task.title)}-${randomBytes(2).toString("hex")}`;
			const root = worktreeRoot(repoRoot, options.baseDir);
			await mkdir(root, { recursive: true });
			const wtPath = path.join(root, branch.slice(BRANCH_PREFIX.length).replace(/[/\\]/g, "-"));
			const branchExists =
				(await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
			await git(repoRoot, ["worktree", "prune"]);
			if (branchExists) await gitOk(repoRoot, ["worktree", "add", "-q", wtPath, branch]);
			else await gitOk(repoRoot, ["worktree", "add", "-q", "-b", branch, wtPath, base]);
			const info: WorktreeInfo = { repoRoot, path: wtPath, branch, base, commits: existing?.commits ?? 0 };
			if (snapshot || existing?.snapshot) info.snapshot = true;
			return { cwd: path.join(wtPath, rel), info };
		},

		async afterRun(task, info) {
			await commitAll(task, info, `offload ${task.id}: ${task.title}`);
			return inspect(info);
		},

		async release(info) {
			const fake = { id: "release", title: "work in progress" } as Task;
			try {
				await commitAll(fake, info, "offload: work in progress (session released)");
			} catch {
				// Keep going: removing with --force would lose the changes, so stop here.
				return info;
			}
			const checked = await inspect(info);
			if (existsSync(info.path)) await gitOk(info.repoRoot, ["worktree", "remove", "--force", info.path]);
			await git(info.repoRoot, ["worktree", "prune"]);
			if (!checked.commits) await git(info.repoRoot, ["branch", "-D", info.branch]);
			return { ...checked, removed: true };
		},
	};
}

export interface OffloadWorktree {
	path: string;
	branch: string;
}

/** Worktrees of this repository on offload/ branches, for the doctor and cleanup. */
export async function listOffloadWorktrees(cwd: string): Promise<OffloadWorktree[]> {
	const r = await git(cwd, ["worktree", "list", "--porcelain"]);
	if (r.code !== 0) return [];
	const result: OffloadWorktree[] = [];
	for (const block of r.stdout.split("\n\n")) {
		const wtPath = block.match(/^worktree (.+)$/m)?.[1];
		const branch = block.match(/^branch refs\/heads\/(.+)$/m)?.[1];
		if (wtPath && branch?.startsWith(BRANCH_PREFIX)) result.push({ path: wtPath, branch });
	}
	return result;
}
