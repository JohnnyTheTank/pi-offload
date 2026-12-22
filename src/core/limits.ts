/** The rules of a run that hold in every engine: limits, stalls, checks, ids. No timers here. */
import type { ShellResult } from "./host.ts";
import type { Task, TaskStatus, VerifyResult } from "./types.ts";

export const MINUTE = 60_000;

/**
 * Sent once when a run reaches its turn limit, after a turn with tool calls: the next model call is
 * certain then, and the request arrives with it. Sent after a final answer, it would start another
 * turn and replace the report.
 */
export const WRAP_UP_MESSAGE =
	"You have reached your turn limit. Stop working now: make no more tool calls and write your final report, including what is left undone.";

/** Sent once when a run reaches its time limit. The time spent waiting in `watch` does not count. */
export const TIME_UP_MESSAGE =
	"You have reached your time limit. Stop working now: make no more tool calls and write your final report, including what is left undone. The task can be continued later.";

/** Added to a message for a subagent that is working: without it the final message tends to cover only the last instruction. */
export const STEER_REMINDER =
	"(Instruction added while you work. Your final message must still report on the whole task.)";

/** After the wrap-up request at the time limit, a run is stopped after this long at the latest. */
export const TIME_GRACE_MS = 2 * MINUTE;
/** A `verify` command is stopped after this long and counts as failed. */
export const VERIFY_TIMEOUT_MS = 10 * MINUTE;

export function isActive(status: TaskStatus): boolean {
	return status === "queued" || status === "running";
}

/** "3", "T3" and "t3" all name task t3. */
export function normalizeId(id: string): string {
	const s = id.trim().toLowerCase();
	return /^\d+$/.test(s) ? `t${s}` : s;
}

/** What to do after a turn that will be followed by another one: ask to wrap up, stop the run, or nothing. */
export function turnLimitStep(
	turns: number,
	limits: { maxTurns?: number; graceTurns?: number },
	wrapUpSent: boolean,
): "wrap-up" | "stop" | undefined {
	const max = limits.maxTurns ?? 0;
	if (max <= 0) return undefined;
	if (turns >= max && !wrapUpSent) return "wrap-up";
	return turns >= max + Math.max(0, limits.graceTurns ?? 3) ? "stop" : undefined;
}

export const turnLimitError = (maxTurns: number) => `stopped after the turn limit of ${maxTurns} turns`;
export const timeLimitError = (timeoutMs: number) =>
	`stopped at the time limit of ${Math.round(timeoutMs / MINUTE)} min`;

function minutesOf(ms: number): string {
	return `${Math.max(1, Math.round(ms / MINUTE))} min`;
}

/** Why a task with a long tool call may be stuck. `what`: tool and summary of its arguments. */
export const toolStallReason = (what: string, ms: number) =>
	`a tool call (${what.trim()}) has been running for ${minutesOf(ms)}`;

export const idleStallReason = (ms: number) =>
	`no progress for ${minutesOf(ms)}: no tool call succeeded that was not a repeat`;

/** Lines and characters of a `verify` command's output kept for the result and the fix request. */
const VERIFY_TAIL_LINES = 30;
const VERIFY_TAIL_CHARS = 3000;

export function verifyResult(command: string, run: Readonly<ShellResult>, fixRuns: number): VerifyResult {
	const lines = run.output.trimEnd().split("\n").slice(-VERIFY_TAIL_LINES).join("\n");
	return {
		command,
		ok: run.code === 0 && !run.timedOut,
		exitCode: run.code,
		timedOut: run.timedOut || undefined,
		tail: lines.length > VERIFY_TAIL_CHARS ? `…${lines.slice(-VERIFY_TAIL_CHARS)}` : lines,
		fixRuns,
	};
}

/** A finished task whose checkout and session are kept longer: its result is unread or its question open. */
const keptLonger = (task: Readonly<Task>) => (task.question || !task.readAt ? 1 : 0);

/**
 * The finished tasks beyond `max`, in the order to release them. Results the main agent has read go
 * first, then the rest; within each, the ones that finished longest ago.
 */
export function releasable<T extends Readonly<Task>>(finished: readonly T[], max: number): T[] {
	return [...finished]
		.sort((a, b) => keptLonger(a) - keptLonger(b) || (a.endedAt ?? 0) - (b.endedAt ?? 0))
		.slice(0, Math.max(0, finished.length - max));
}
