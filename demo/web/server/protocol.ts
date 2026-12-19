/**
 * What the demo server and the browser exchange. The browser imports only types from here, so
 * this file imports nothing; `host.ts` checks that the copies below match pi-offload's types.
 *
 * The server owns all state: the main agent's chat and the tasks. The browser gets a snapshot
 * when it connects to `GET /api/events`, then the changes, so a reload shows the same state.
 */

/** One part of a chat message, close to assistant-ui's message parts. */
export type ChatPart =
	| { type: "text"; text: string }
	| { type: "reasoning"; text: string }
	| {
			type: "tool-call";
			toolCallId: string;
			toolName: string;
			args: Record<string, unknown>;
			/** Set once the tool finished. */
			result?: string;
			isError?: boolean;
	  };

export interface ChatMessage {
	id: string;
	role: "user" | "assistant";
	parts: ChatPart[];
	/** Assistant messages only. */
	status?: "running" | "complete" | "cancelled" | "error";
	error?: string;
	createdAt: number;
}

/** Synthetic tool names for pi-offload's own messages, so the browser can render them as cards. */
export const RESULT_TOOL = "offload_result";
export const NOTICE_TOOL = "offload_notice";
/** A report from running tasks to the main agent (scratchpad entries with `to: ["main"]`). */
export const REPORT_TOOL = "offload_report";

/** Arguments of the synthetic `offload_report` tool call: the numbers of the scratchpad entries. */
export interface ReportArgs {
	seqs: number[];
}

export type TaskStatus = "queued" | "running" | "done" | "failed" | "cancelled" | "interrupted";

/** Arguments of the synthetic `offload_result` tool call (pi-offload's `ResultDetails`). */
export interface ResultArgs {
	tasks: { id: string; title: string; status: TaskStatus }[];
}

/** The fields of a pi-offload `Task` the browser shows, plus whether it can be continued. */
export interface TaskView {
	id: string;
	title: string;
	prompt: string;
	agent?: string;
	modelLabel?: string;
	status: TaskStatus;
	createdAt: number;
	startedAt?: number;
	endedAt?: number;
	activity?: string;
	toolCalls: number;
	turns: number;
	usage: { input: number; output: number; cost: number };
	resultText?: string;
	error?: string;
	runs: number;
	worktree?: { branch: string; path: string; commits?: number; diffstat?: string; removed?: boolean };
	canContinue: boolean;
	/** The task waits in `watch` for this ("logs/server.log /ERROR/"); its model is not called meanwhile. */
	waiting?: string;
}

/** pi-offload's `TranscriptEntry`. */
export type TranscriptEntry =
	| { kind: "prompt" | "steer" | "continue"; text: string; at: number }
	| { kind: "assistant"; text: string; at: number }
	| { kind: "tool"; name: string; summary: string; at: number }
	| { kind: "tool_result"; name: string; isError: boolean; text: string; at: number }
	| { kind: "info" | "error"; text: string; at: number }
	| { kind: "note"; text: string; at: number };

export interface ServerInfo {
	model: string;
	subagentModel: string;
	cwd: string;
	/** Scripted faux models, no API calls. */
	mock: boolean;
}

/** pi-offload's `ScratchpadAuthor`. */
export type ScratchpadAuthor = { kind: "task"; id: string; title: string } | { kind: "main" } | { kind: "user" };

/** pi-offload's `ScratchpadEntry`: a note on the scratchpad the tasks, the main agent and the user share. */
export interface ScratchpadEntry {
	seq: number;
	at: number;
	author: ScratchpadAuthor;
	text: string;
	topic?: string;
	/** Task ids the entry is meant for; none means everyone. */
	to?: string[];
	/** The author asked this with `ask_question` and waits for an answer. */
	question?: boolean;
}

/** Reply to `POST /api/scratchpad`. */
export interface NoteWritten {
	seq: number;
	/** Running tasks that received the entry right away. */
	deliveredTo: string[];
}

export interface Snapshot {
	info: ServerInfo;
	messages: ChatMessage[];
	running: boolean;
	tasks: TaskView[];
	notes: ScratchpadEntry[];
}

/** Server-sent events on `/api/events`: `event:` is the key, `data:` the JSON payload. */
export interface ServerEvents {
	snapshot: Snapshot;
	message: ChatMessage;
	running: { running: boolean };
	task: TaskView;
	transcript: { taskId: string; entry: TranscriptEntry };
	note: { entry: ScratchpadEntry; deliveredTo: string[] };
}

export type ServerEvent = { [K in keyof ServerEvents]: { type: K; data: ServerEvents[K] } }[keyof ServerEvents];
