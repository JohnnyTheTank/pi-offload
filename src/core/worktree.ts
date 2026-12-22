/**
 * Git worktree isolation: each isolated task works in its own worktree on its own branch, so
 * parallel writers cannot collide. Changes are committed to the branch when a run ends; the
 * worktree directory is removed when the session is released, the branch only if it has no commits.
 * A checkout with uncommitted changes is snapshotted first, so the task starts from what the user sees.
 */
import { createHash, randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { nodeHost, type ProgramResult, type WorkHost } from "./host.ts";
import type { Task, WorkspaceProvider, WorktreeInfo } from "./types.ts";

export const BRANCH_PREFIX = "offload/";

/** Starts the commit message of a snapshot. */
const SNAPSHOT_SUBJECT = "offload snapshot:";

export class WorktreeError extends Error {
	override name = "WorktreeError";
}

export type GitResult = ProgramResult;

export function git(
	cwd: string,
	args: string[],
	env?: Record<string, string>,
	host: WorkHost = nodeHost,
): Promise<GitResult> {
	return host.run(["git", ...args], { cwd, env });
}

/** Runs git and returns its output; a failure throws with what git said. */
async function gitOk(host: WorkHost, cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
	const r = await git(cwd, args, env, host);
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
export async function snapshotCommit(
	repoRoot: string,
	label: string,
	host: WorkHost = nodeHost,
): Promise<string | undefined> {
	const status = await git(repoRoot, ["status", "--porcelain", "--untracked-files=all"], undefined, host);
	if (status.code !== 0 || !status.stdout.trim()) return undefined;
	const dir = await host.tempDir("pi-offload-index-");
	try {
		const tmpIndex = path.join(dir, "index");
		const realIndex = path.resolve(repoRoot, await gitOk(host, repoRoot, ["rev-parse", "--git-path", "index"]));
		if (await host.exists(realIndex)) await host.copyFile(realIndex, tmpIndex);
		const env = { GIT_INDEX_FILE: tmpIndex };
		await gitOk(host, repoRoot, ["add", "-A"], env);
		const tree = await gitOk(host, repoRoot, ["write-tree"], env);
		const args = ["commit-tree", tree, "-p", "HEAD", "-m", `${SNAPSHOT_SUBJECT} uncommitted changes for ${label}`];
		let r = await git(repoRoot, args, undefined, host);
		if (r.code !== 0 && /user\.(name|email)|identity/i.test(r.stderr))
			r = await git(repoRoot, [...FALLBACK_IDENTITY, ...args], undefined, host);
		if (r.code !== 0) throw new WorktreeError(`snapshot of uncommitted changes failed: ${r.stderr.trim()}`);
		return r.stdout.trim();
	} finally {
		await host.remove(dir);
	}
}

/**
 * Applies a task's changes (its branch against its base) to the files of the main checkout. Only the
 * working tree changes: no commit, no index, no merge. All or nothing: if a change does not fit,
 * nothing is written and the error says how to apply it with conflict markers instead.
 */
export async function applyWorktree(info: WorktreeInfo, host: WorkHost = nodeHost): Promise<{ files: string[] }> {
	const names = await gitOk(host, info.repoRoot, ["diff", "--name-only", info.base, info.branch]);
	const files = names ? names.split("\n") : [];
	if (!files.length) throw new WorktreeError(`Branch ${info.branch} has no changes against its base`);
	const dir = await host.tempDir("pi-offload-apply-");
	try {
		const patch = path.join(dir, "task.patch");
		await gitOk(host, info.repoRoot, ["diff", "--binary", `--output=${patch}`, info.base, info.branch]);
		const r = await git(info.repoRoot, ["apply", "--whitespace=nowarn", patch], undefined, host);
		if (r.code !== 0) {
			throw new WorktreeError(
				`The changes do not apply cleanly, so nothing was changed:\n${r.stderr.trim()}\n` +
					`To apply them with conflict markers (this also stages them): git diff ${info.base.slice(0, 10)} ${info.branch} | git apply --3way`,
			);
		}
		return { files };
	} finally {
		await host.remove(dir);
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
	/** The machine the repository is on. Default: this one. */
	host?: WorkHost;
	/**
	 * The end of a new branch's name, which keeps it apart from those of other sessions. Default: random.
	 * An engine that runs `acquire` again after a crash returns the same one, and gets the worktree the
	 * first attempt made.
	 */
	suffix?: (task: Readonly<Task>) => string;
}

export function createGitWorkspace(options: GitWorkspaceOptions = {}): WorkspaceProvider {
	const host = options.host ?? nodeHost;
	const commitAll = async (task: Readonly<Task>, info: WorktreeInfo, message: string): Promise<void> => {
		if (!(await host.exists(info.path))) return;
		await gitOk(host, info.path, ["add", "-A"]);
		const status = await gitOk(host, info.path, ["status", "--porcelain"]);
		if (!status) return;
		const args = ["commit", "-q", "-m", message];
		if (!options.runHooks) args.push("--no-verify");
		let r = await git(info.path, args, undefined, host);
		if (r.code !== 0 && /user\.(name|email)|identity/i.test(r.stderr)) {
			// No git identity configured: commit as pi-offload rather than lose the work.
			r = await git(info.path, [...FALLBACK_IDENTITY, ...args], undefined, host);
		}
		if (r.code !== 0) throw new WorktreeError(`commit in ${info.path} failed for ${task.id}: ${r.stderr.trim()}`);
	};

	const inspect = async (info: WorktreeInfo): Promise<WorktreeInfo> => {
		const count = await git(info.repoRoot, ["rev-list", "--count", `${info.base}..${info.branch}`], undefined, host);
		const commits = count.code === 0 ? Number(count.stdout.trim()) || 0 : 0;
		let diffstat: string | undefined;
		if (commits) {
			const stat = await git(
				info.repoRoot,
				["diff", "--stat", "--stat-width=100", `${info.base}...${info.branch}`],
				undefined,
				host,
			);
			const lines = stat.stdout.trimEnd().split("\n");
			diffstat =
				lines.length > 25
					? [...lines.slice(0, 24), `… ${lines.length - 25} more`, lines.at(-1)].join("\n")
					: stat.stdout.trimEnd();
		}
		return { ...info, commits, diffstat };
	};

	/** The worktree an earlier `acquire` made before it was cut off: nothing worked in it yet, so its head is its base. */
	const unfinished = async (repoRoot: string, wtPath: string, branch: string): Promise<WorktreeInfo | undefined> => {
		const head = await git(wtPath, ["log", "-1", "--format=%H %s"], undefined, host);
		const current = await git(wtPath, ["branch", "--show-current"], undefined, host);
		if (head.code !== 0 || current.stdout.trim() !== branch) return undefined;
		const [base = "", ...subject] = head.stdout.trim().split(" ");
		const info: WorktreeInfo = { repoRoot, path: wtPath, branch, base, commits: 0 };
		if (subject.join(" ").startsWith(SNAPSHOT_SUBJECT)) info.snapshot = true;
		return info;
	};

	return {
		async acquire(task, cwd, existing) {
			const top = await git(cwd, ["rev-parse", "--show-toplevel"], undefined, host);
			if (top.code !== 0) {
				throw new WorktreeError(`Worktree isolation needs a git repository, and ${cwd} is not inside one`);
			}
			const repoRoot = top.stdout.trim();
			// Asked of git: `cwd` may lead there through a symbolic link, and `repoRoot` does not.
			const rel = (await gitOk(host, cwd, ["rev-parse", "--show-prefix"])).replace(/\/$/, "");
			if (existing && !existing.removed && (await host.exists(existing.path))) {
				return { cwd: path.join(existing.path, rel), info: existing };
			}
			const head = await git(repoRoot, ["rev-parse", "HEAD"], undefined, host);
			if (head.code !== 0) throw new WorktreeError("Worktree isolation needs at least one commit in the repository");
			const suffix = options.suffix?.(task) ?? randomBytes(2).toString("hex");
			const branch = existing?.branch ?? `${BRANCH_PREFIX}${task.id}-${slugify(task.title)}-${suffix}`;
			const baseDir = options.baseDir ?? path.join(await host.tempRoot(), "pi-offload-worktrees");
			const root = worktreeRoot(repoRoot, baseDir);
			const wtPath = path.join(root, branch.slice(BRANCH_PREFIX.length).replace(/[/\\]/g, "-"));
			if (!existing && options.suffix && (await host.exists(wtPath))) {
				const made = await unfinished(repoRoot, wtPath, branch);
				if (made) return { cwd: path.join(wtPath, rel), info: made };
			}
			// A new worktree starts from what the user sees, uncommitted changes included.
			const snapshot = existing ? undefined : await snapshotCommit(repoRoot, task.id, host);
			const base = existing?.base ?? snapshot ?? head.stdout.trim();
			await host.mkdir(root);
			const branchExists =
				(await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], undefined, host)).code === 0;
			await git(repoRoot, ["worktree", "prune"], undefined, host);
			if (branchExists) await gitOk(host, repoRoot, ["worktree", "add", "-q", wtPath, branch]);
			else await gitOk(host, repoRoot, ["worktree", "add", "-q", "-b", branch, wtPath, base]);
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
			if (await host.exists(info.path)) await gitOk(host, info.repoRoot, ["worktree", "remove", "--force", info.path]);
			await git(info.repoRoot, ["worktree", "prune"], undefined, host);
			if (!checked.commits) await git(info.repoRoot, ["branch", "-D", info.branch], undefined, host);
			return { ...checked, removed: true };
		},
	};
}

export interface OffloadWorktree {
	path: string;
	branch: string;
}

/** Worktrees of this repository on offload/ branches, for the doctor and cleanup. */
export async function listOffloadWorktrees(cwd: string, host: WorkHost = nodeHost): Promise<OffloadWorktree[]> {
	const r = await git(cwd, ["worktree", "list", "--porcelain"], undefined, host);
	if (r.code !== 0) return [];
	const result: OffloadWorktree[] = [];
	for (const block of r.stdout.split("\n\n")) {
		const wtPath = block.match(/^worktree (.+)$/m)?.[1];
		const branch = block.match(/^branch refs\/heads\/(.+)$/m)?.[1];
		if (wtPath && branch?.startsWith(BRANCH_PREFIX)) result.push({ path: wtPath, branch });
	}
	return result;
}
