/** What the durable engine stores: the board of a conversation's tasks, and the state of one subagent. */
import type { Actor, Isolation, ScratchpadEntry, Task, ThinkingLevel } from "../core/types.ts";
import type { FileCursor } from "../core/watch.ts";
import type { ConversationId, DurableModule, EntryId, TaskId } from "./runtime.ts";

export interface ModelRef {
	provider: string;
	modelId: string;
}

/** How a task runs. Fixed when it is delegated, so a continuation runs the same way. */
export type TaskSpec = {
	model?: ModelRef;
	thinkingLevel?: ThinkingLevel;
	/** Tools the agent file allows; pi-offload's own come on top. Unset: all. */
	tools?: string[];
	disallowedTools?: string[];
	/** The agent file's prompt. */
	systemPrompt?: string;
	/** `replace`: the agent's prompt takes the place of pi-offload's text for subagents. */
	promptMode?: "append" | "replace";
	maxTurns: number;
	graceTurns: number;
	timeoutMs: number;
	isolation: Isolation;
	verify?: string;
	verifyRetries: number;
};

/** One task on the board: the task as every engine knows it, and what this engine needs to run it. */
export type BoardTask = {
	task: Task;
	spec: TaskSpec;
	/** Keeps branches and files of this task apart from those of other sessions. */
	seed: string;
	/** The subagent's conversation, from the first run on. */
	child?: ConversationId;
	/** The `offload.run` task of the current run. */
	run?: TaskId;
	/** What the next prompt says, when it is not the task's own. */
	next?: string;
	/** Messages that found no working subagent to take them. They go into the next prompt. */
	pending: string[];
	/** Who asked to cancel the current run. */
	cancel?: Actor;
	/** Runs that fix a failed check, in the current run. */
	fixRuns?: number;
	/** The task that removes its worktree. */
	release?: TaskId;
	/** When it last wrote to the scratchpad, for the limit. */
	writes: number[];
};

export type Board = {
	counter: number;
	tasks: Record<string, BoardTask>;
	notes: ScratchpadEntry[];
	/** Highest scratchpad entry each reader has seen. */
	seen: Record<string, number>;
	/** What tool calls did, by the id of their durable task: a call that runs again after a crash finds it. */
	calls: { id: string; result: string }[];
};

export type OpenCall = { id: string; name: string; summary: string; key: string };

/** The state of a subagent's current run, on its own conversation. */
export type Child = {
	taskId: string;
	parentId: ConversationId;
	/** The run's durable task. */
	run: TaskId;
	/** Name for the next signal; every signal is used once. */
	counter: number;
	/** Settlements the run still waits for. */
	settles: string[];
	/** The running clock's signal, and its task. */
	tick?: { key: string; task: TaskId; at: number };
	/** Start of the working time that counts for the limit. */
	since: number;
	/** Time spent in `watch` since then. */
	watchedMs: number;
	watching: { calls: TaskId[]; since: number };
	cursors: Record<string, FileCursor>;
	timeUp?: { at: number; turns: number };
	wrappedUp?: "turns" | "time";
	/** The limit that ended the run. */
	stopped?: "turns" | "time";
	/** Tool calls reported as stuck. */
	reported: TaskId[];
	idleReported?: boolean;
	progressAt: number;
	/** When the run went on after a time in which nothing could run. */
	resumedAt?: number;
	/** Entries up to this one are counted in the task. */
	last?: EntryId;
	open: OpenCall[];
	doneKeys: string[];
	failedKeys: string[];
};

export const emptyBoard = (): Board => ({ counter: 0, tasks: {}, notes: [], seen: {}, calls: [] });

/** Undefined where there is nothing: documents take plain JSON only. */
export function json<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

/** Written as plain object types: the interfaces of the core have no index signature, which documents ask for. */
type Plain<T> = T extends string | number | boolean | null | undefined
	? T
	: T extends object
		? { [K in keyof T]: Plain<T[K]> }
		: T;

export function defineDocs(durable: DurableModule) {
	const checkpointWhen = (_value: unknown, _ops: unknown, info: { deltasSinceBase: number }) =>
		info.deltasSinceBase >= 50;
	return {
		BoardDoc: durable.defineDoc<Plain<Board>>({
			kind: "offload.board",
			version: 1,
			scope: "conversation",
			history: "latest",
			fork: "initial",
			initial: emptyBoard,
			checkpointWhen,
		}),
		/** `taskId` is empty in a conversation that is no subagent's. */
		ChildDoc: durable.defineDoc<Plain<Child>>({
			kind: "offload.child",
			version: 1,
			scope: "conversation",
			history: "latest",
			fork: "initial",
			initial: () => ({
				taskId: "",
				parentId: 0 as ConversationId,
				run: 0 as TaskId,
				counter: 0,
				settles: [],
				since: 0,
				watchedMs: 0,
				watching: { calls: [], since: 0 },
				cursors: {},
				reported: [],
				progressAt: 0,
				open: [],
				doneKeys: [],
				failedKeys: [],
			}),
			checkpointWhen,
		}),
	};
}

export type Docs = ReturnType<typeof defineDocs>;

/** Resets what belongs to one run. */
export function beginRun(child: Child, now: number): void {
	child.since = now;
	child.watchedMs = 0;
	child.watching = { calls: [], since: 0 };
	delete child.timeUp;
	delete child.wrappedUp;
	delete child.stopped;
	child.reported = [];
	delete child.idleReported;
	delete child.resumedAt;
	child.progressAt = now;
	child.open = [];
	child.doneKeys = [];
	child.failedKeys = [];
}

/**
 * Leaves out a time in which nothing could run: the process was down, or the computer asleep. A run is
 * looked at regularly, so a look that comes `late` ms after its time tells how long that was.
 */
export function skipDowntime(child: Child, now: number, late: number): void {
	if (!child.tick) return;
	const lost = now - child.tick.at;
	if (lost < late) return;
	child.tick.at = now;
	child.resumedAt = now;
	child.progressAt = Math.min(now, child.progressAt + lost);
	if (child.timeUp) child.timeUp.at += lost;
	// Time in `watch` does not count anyway.
	if (!child.watching.calls.length) child.since += lost;
}

/** Working time of the run: waiting in `watch` does not count. */
export function workedMs(child: Readonly<Child>, now: number): number {
	const waiting = child.watching.calls.length ? now - child.watching.since : 0;
	return now - child.since - child.watchedMs - waiting;
}
