/**
 * Shared types of the UI-free core. Nothing here depends on pi's TUI.
 */
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export type AnyModel = Model<Api>;
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * `interrupted`: the task was running when its parent session ended (reload, quit, switch).
 * It can be continued like a finished task if its session was saved.
 */
export type TaskStatus = "queued" | "running" | "done" | "failed" | "cancelled" | "interrupted";

/** Who caused an action: the main agent through a tool, or the user/host directly. */
export type Actor = "agent" | "user";

export type Isolation = "none" | "worktree";

/** Everything needed to start (or resume) one subagent session. */
export interface TaskSpec {
	/** Short label shown in lists. */
	title: string;
	/** Full, self-contained instructions for the subagent. */
	prompt: string;
	/** Working directory. With worktree isolation this is replaced by the matching worktree path. */
	cwd: string;
	/** Name of the agent definition, if one was used. */
	agent?: string;
	model?: AnyModel;
	thinkingLevel?: ThinkingLevel;
	/** Model/auth runtime shared with the main session. */
	modelRuntime?: ModelRuntime;
	/** Tool allowlist. Undefined: the same defaults the main agent gets from settings. */
	tools?: string[];
	/** Tool denylist (names or patterns), applied after `tools`, extension and MCP tools included. */
	excludeTools?: string[];
	/** Agent-specific system prompt. */
	systemPrompt?: string;
	/** `append` (default): added after the subagent prompt. `replace`: used instead of it. */
	promptMode?: "append" | "replace";
	/** Turns (assistant messages) per run before a wrap-up request. 0 or undefined: unlimited. */
	maxTurns?: number;
	/** Extra turns after the wrap-up request before the run is aborted. Default 3. */
	graceTurns?: number;
	/** Wall-clock limit per run. 0 or undefined: none. */
	timeoutMs?: number;
	/** Shell command pi-offload runs in the task's directory after a run that ended normally. */
	verify?: string;
	/** Runs that continue the task to fix a failed `verify` before it is reported. Default 1. */
	verifyRetries?: number;
	isolation?: Isolation;
	/** Trust state of the project, as the main session sees it. Undefined: trusted. */
	projectTrusted?: boolean;
	/** Extensions the main session loaded only for this run (`pi -e`), passed on to subagents. */
	extensionPaths?: string[];
	/** Directory for persisted subagent sessions. Undefined: in memory only. */
	sessionDir?: string;
	/** Session file to resume. */
	sessionFile?: string;
}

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

/** Usage of one subagent model call, for roll-up into the main session. */
export interface UsageReport {
	provider: string;
	model: string;
	usage: Usage;
}

/** Events a subagent session reports to the manager. */
export type SubagentEvent =
	/**
	 * One assistant message. `toolCalls`: tool calls it made (0: a final answer). `failed`: the
	 * message ended with an error or was aborted; it does not count against the turn limit.
	 */
	| {
			type: "turn";
			text: string;
			usage?: UsageReport;
			toolCalls?: number;
			failed?: boolean;
			/** Context window use after this call, in percent. */
			contextPercent?: number;
	  }
	/** `key`: identifies the call by tool and arguments, so repeats and retries can be told apart. */
	| { type: "tool_start"; name: string; summary: string; key?: string }
	| { type: "tool_end"; name: string; isError: boolean; text: string; key?: string }
	/** The session's context was compacted. */
	| { type: "compacted" }
	| { type: "retry"; text: string }
	| { type: "error"; text: string }
	| { type: "settled"; aborted: boolean; text?: string; error?: string };

/** Minimal control surface of one subagent session. */
export interface SubagentHandle {
	/** Start a run, or continue a finished one. Settles independently of the `settled` event. */
	prompt(text: string): Promise<unknown>;
	/** Inject a message into the running run. Resolves to `false` when no run is left to take it. */
	steer(text: string): Promise<unknown>;
	/** Abort the current run, also one that is still starting; resolves when idle. */
	abort(): Promise<void>;
	/** Shut down extensions (MCP connections...) and free the session. */
	dispose(): Promise<void> | void;
	/** Session file, when the session is persisted. */
	readonly sessionFile?: string;
}

export type SessionFactory = (
	task: Readonly<Task>,
	spec: TaskSpec,
	emit: (event: SubagentEvent) => void,
) => Promise<SubagentHandle>;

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
