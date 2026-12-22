/**
 * Types every engine shares: what a task is, whatever runs it. Nothing here depends on a pi package.
 */

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * `interrupted`: the task was running when its parent session ended (reload, quit, switch).
 * It can be continued like a finished task if its session was saved.
 */
export type TaskStatus = "queued" | "running" | "done" | "failed" | "cancelled" | "interrupted";

/** Who caused an action: the main agent through a tool, or the user/host directly. */
export type Actor = "agent" | "user";

export type Isolation = "none" | "worktree";

export interface TaskUsage {
	/** New prompt tokens: uncached input plus cache writes. */
	input: number;
	output: number;
	/**
	 * Prompt tokens read from the provider's cache, summed over all model calls. Each call reads the
	 * whole cached prefix again, so this grows much faster than the work done; it is kept apart.
	 */
	cacheRead?: number;
	/** USD, as reported by the provider catalog. */
	cost: number;
}

export interface WorktreeInfo {
	/** Root of the main repository. */
	repoRoot: string;
	/** Path of the worktree. */
	path: string;
	branch: string;
	/** Commit the branch started from. */
	base: string;
	/**
	 * `base` is a snapshot of uncommitted changes in the checkout (on top of its HEAD), so the task saw
	 * them. Bring the task's work back with a diff against `base`, not a merge, which would commit the
	 * snapshot too.
	 */
	snapshot?: boolean;
	/** The worktree directory was removed (the branch may still exist). */
	removed?: boolean;
	/** Commits on the branch beyond `base`, as of the last check. */
	commits?: number;
	/** `git diff --stat` of the branch against `base`, as of the last check. */
	diffstat?: string;
}

export interface Task {
	id: string;
	title: string;
	prompt: string;
	/** Working directory the task was given (the main checkout, also with worktree isolation). */
	cwd: string;
	agent?: string;
	/** "provider/id[:thinking]" of the model, if known. */
	modelLabel?: string;
	status: TaskStatus;
	createdAt: number;
	startedAt?: number;
	endedAt?: number;
	/** One line describing what the subagent is doing right now. */
	activity?: string;
	toolCalls: number;
	/** Assistant messages over all runs. */
	turns: number;
	usage: TaskUsage;
	/** Final assistant text of the last run. */
	resultText?: string;
	/** File with the full result, when it was too long for the main context. */
	resultFile?: string;
	error?: string;
	cancelledBy?: Actor;
	/** Runs started (1 + continuations). */
	runs: number;
	/** Messages sent to the task after it was created (steers and continuations). */
	steers: string[];
	/** Saved session of the subagent, if persisted. */
	sessionFile?: string;
	worktree?: WorktreeInfo;
	/** Highest scratchpad entry this task has seen. Saved with the task record. */
	notesSeen?: number;
	/** A question the task asked (`ask_question`) that nobody has answered yet. */
	question?: TaskQuestion;
	/** The last run was asked to wrap up at its turn limit or its time limit. */
	wrappedUp?: "turns" | "time";
	/** The last check of `verify`, run by pi-offload itself. */
	verify?: VerifyResult;
	/** Tool calls of the last run that failed and did not succeed later with the same arguments. */
	toolErrors?: number;
	/** How full the subagent's context window was after its last model call, in percent. */
	contextPercent?: number;
	/** Times the subagent's context was compacted, over all runs. */
	compactions?: number;
	/** When the main agent got the result of the last run (as a message or from `task_status`). */
	readAt?: number;
}

export interface TaskQuestion {
	/** Number of the scratchpad entry that holds the question. */
	seq: number;
	text: string;
	/** Who was asked: "main" (the dispatcher, for the user) or task ids. */
	to: string[];
}

export type TranscriptEntry =
	| { kind: "prompt" | "steer" | "continue"; text: string; at: number }
	| { kind: "assistant"; text: string; at: number }
	| { kind: "tool"; name: string; summary: string; at: number }
	| { kind: "tool_result"; name: string; isError: boolean; text: string; at: number }
	| { kind: "info" | "error"; text: string; at: number }
	/** A scratchpad entry that reached the task. */
	| { kind: "note"; text: string; at: number };

/** Prepares and cleans up isolated working copies (git worktrees). */
export interface WorkspaceProvider {
	/** Create a worktree, or recreate it from `existing.branch`. Returns the cwd to use and the info. */
	acquire(task: Readonly<Task>, cwd: string, existing?: WorktreeInfo): Promise<{ cwd: string; info: WorktreeInfo }>;
	/** After a run: commit changes on the branch and update commits/diffstat. */
	afterRun(task: Readonly<Task>, info: WorktreeInfo): Promise<WorktreeInfo>;
	/** Remove the worktree directory. The branch is kept if it has commits, deleted otherwise. */
	release(info: WorktreeInfo): Promise<WorktreeInfo>;
}

/** Who wrote a scratchpad entry. */
export type ScratchpadAuthor = { kind: "task"; id: string; title: string } | { kind: "main" } | { kind: "user" };

/** One entry of the shared scratchpad. */
export interface ScratchpadEntry {
	/** 1, 2, 3... per main session. */
	seq: number;
	at: number;
	author: ScratchpadAuthor;
	text: string;
	topic?: string;
	/** Task ids the entry is meant for. Undefined: everyone. */
	to?: string[];
	/** The author waits for an answer to this entry. */
	question?: boolean;
}

/** A `verify` command run by pi-offload after a task's run. */
export interface VerifyResult {
	command: string;
	ok: boolean;
	exitCode: number | null;
	timedOut?: boolean;
	/** The end of its output. */
	tail: string;
	/** Fix runs that were started because it failed. */
	fixRuns: number;
}
