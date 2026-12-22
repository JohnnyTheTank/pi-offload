/**
 * Types of the pi SDK engine: how the task manager talks to a subagent session (`AgentSession`).
 */
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Isolation, Task, ThinkingLevel } from "../core/types.ts";

export type AnyModel = Model<Api>;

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
