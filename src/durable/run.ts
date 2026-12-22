/**
 * The durable tasks behind a run. One `offload.run` task drives one run of one subagent: it prepares
 * the worktree and the conversation, sends the prompt, sleeps until the subagent is done or a limit
 * needs a look, runs the check, and reports. Each step is a phase that can run again after a crash.
 */
import path from "node:path";
import type { RunFailure, TaskDefinition, TaskRuntime } from "@earendil-works/pi-durable";
import { resultMessage, truncate, verifyFixMessage, verifyOutcome } from "../core/format.ts";
import type { WorkHost } from "../core/host.ts";
import {
	idleStallReason,
	isActive,
	MINUTE,
	releasable,
	TIME_UP_MESSAGE,
	timeLimitError,
	toolStallReason,
	turnLimitError,
	turnLimitStep,
	verifyResult,
	WRAP_UP_MESSAGE,
} from "../core/limits.ts";
import { unreadEntries } from "../core/scratchpad.ts";
import { runStartText, stallLine, stallsText } from "../core/texts.ts";
import { WATCH_TOOL } from "../core/tool-specs.ts";
import type { TaskStatus } from "../core/types.ts";
import { createGitWorkspace } from "../core/worktree.ts";
import { type Board, type BoardTask, beginRun, type Child, json, skipDowntime, workedMs } from "./docs.ts";
import {
	draftOf,
	type Engine,
	errorText,
	fromMain,
	now,
	openBoard,
	openChild,
	pump,
	quietEntry,
	REPORT_ENTRY,
	requeue,
	STOP,
	senderOf,
	sendToChild,
	tellMain,
} from "./engine.ts";
import { envHost } from "./env-host.ts";
import { foldChild, lastAnswer } from "./fold.ts";
import type { Context, ConversationId, TaskId, Tx } from "./runtime.ts";

type RunInput = { taskId: string };
type RunState =
	| { phase: "setup" }
	| { phase: "prompt" }
	| { phase: "wait" }
	| { phase: "verify" }
	| { phase: "finish"; status: TaskStatus; error?: string };
type Rt = TaskRuntime<RunInput, RunState, null, object>;
type Next = Awaited<ReturnType<Parameters<Rt["commit"]>[0]>>;
type Step = (record: BoardTask, rt: Rt, context: Context) => Promise<void>;

const ENDED = { status: "terminal", outcome: { status: "completed", result: null } } as const;
const go = (checkpoint: RunState) => ({ status: "running", checkpoint }) as const;
const finish = (status: TaskStatus, error?: string) =>
	go({ phase: "finish", status, ...(error !== undefined && { error }) });

/** Defines the engine's durable tasks. */
export function defineTasks(engine: Engine) {
	const { durable, docs, timing } = engine;
	const { withAbortSignal } = engine.runtime;

	const recordOf = async (rt: Rt, id: string, context: Context): Promise<BoardTask> => {
		const board = (await rt.snapshot(docs.BoardDoc, rt.conversationId, context)) as Board | undefined;
		const record = board?.tasks[id];
		if (!record) throw new Error(`Task ${id} is not on the board`);
		return record;
	};

	/** A commit that sees the task's record. */
	const change = (
		rt: Rt,
		id: string,
		context: Context,
		fn: (record: BoardTask, tx: Tx, board: Board) => Next | Promise<Next>,
	) =>
		rt.commit(async (tx) => {
			const board = await openBoard(engine, tx, rt.conversationId);
			return fn(board.tasks[id]!, tx, board);
		}, context);

	const hostOf = async (rt: Rt, context: Context): Promise<WorkHost> => {
		const env = await rt.env(context);
		if (!env) throw new Error("This host has no environment to run commands in");
		return envHost(env, context, withAbortSignal);
	};

	const workspaceOf = (host: WorkHost, record: BoardTask) => createGitWorkspace({ host, suffix: () => record.seed });

	const directoryOf = (record: Readonly<BoardTask>, host: WorkHost): Promise<string> | string => {
		const { cwd, worktree } = record.task;
		if (!worktree || worktree.removed) return cwd;
		// The task may work in a directory below the repository's root; `acquire` finds it again.
		return workspaceOf(host, record)
			.acquire(record.task, cwd, worktree)
			.then((w) => w.cwd);
	};

	/** A failure of the engine's own work fails the task instead of leaving it running. */
	const step =
		(run: Step) =>
		async (task: { input: RunInput }, rt: Rt, context: Context): Promise<void> => {
			try {
				await run(await recordOf(rt, task.input.taskId, context), rt, context);
			} catch (err) {
				// The host is closing, or the run was aborted: this phase runs again, or `abort` does.
				if (rt.signal.aborted) throw err;
				await rt.commit(() => finish("failed", errorText(err)), context);
			}
		};

	const setup: Step = async (record, rt, context) => {
		const { id } = record.task;
		if (record.cancel) return rt.commit(() => finish("cancelled"), context);
		if (record.release !== undefined) await rt.waitForTask(record.release, context);
		const task = (await recordOf(rt, id, context)).task;
		let { cwd } = task;
		if (record.spec.isolation === "worktree") {
			const host = await hostOf(rt, context);
			const got = await workspaceOf(host, record).acquire(task, task.cwd, task.worktree);
			cwd = got.cwd;
			await change(rt, id, context, (r) => {
				r.task.worktree = json(got.info);
				return undefined;
			});
		}
		const first = record.child === undefined;
		let child = record.child;
		if (child === undefined) {
			await change(rt, id, context, async (r, tx) => {
				child = (await tx.createConversation({ ownership: { kind: "task", taskId: rt.taskId } })).id;
				r.child = child;
				return undefined;
			});
		}
		const conversationId = child!;
		await change(rt, id, context, async (_r, tx) => {
			const state = await openChild(engine, tx, conversationId);
			state.taskId = id;
			state.parentId = rt.conversationId;
			state.run = rt.taskId;
			return undefined;
		});
		const { spec } = record;
		const about = { conversationId, parentId: rt.conversationId, taskId: id, title: task.title, cwd, spec, first };
		if (engine.host.prepare) await engine.host.prepare(about, asAccess(rt), context);
		else await configureChild(engine, rt, conversationId, { cwd, spec }, context);
		await rt.commit(() => go({ phase: "prompt" }), context);
	};

	const prompt: Step = async (record, rt, context) => {
		const handle = await rt.conversation(record.child!, context);
		if (!handle) throw new Error("The subagent's conversation is gone");
		await change(rt, record.task.id, context, async (r, tx, board) => {
			if (r.cancel) return finish("cancelled");
			const { task } = r;
			const child = await openChild(engine, tx, r.child!);
			const parts = [r.next ?? task.prompt, ...r.pending.map((m) => `Additional instruction: ${m}`)];
			if (engine.config().scratchpad !== "off") {
				const unread = unreadEntries(board.notes, board.seen[task.id] ?? 0, task.id);
				const peers = Object.values(board.tasks).filter((p) => p !== r && isActive(p.task.status));
				const intro = runStartText(
					peers.map((p) => p.task).filter((p) => p.id !== task.id),
					unread,
				);
				if (intro) parts.push(intro);
				if (unread.length) board.seen[task.id] = unread.at(-1)!.seq;
			}
			const key = `settled:${++child.counter}`;
			const text = parts.join("\n\n");
			await handle.admit(tx, {
				type: "input",
				whenBusy: "steer",
				notify: { taskId: rt.taskId, key },
				...draftOf(engine, { text, to: "task", kind: "prompt", taskId: task.id, from: fromMain(rt.conversationId) }),
			});
			beginRun(child, now());
			child.settles = [key];
			task.runs++;
			delete task.wrappedUp;
			delete task.toolErrors;
			delete r.next;
			r.pending = [];
			return sleep(tx, rt, r, child);
		});
	};

	/** Sleep until the subagent settled, the run was cancelled, or a limit needs a look. */
	const sleep = async (tx: Tx, rt: Rt, record: BoardTask, child: Child): Promise<Next> => {
		const at = now() + Math.max(20, nextLook(engine, record, child));
		if (Number.isFinite(at) && (!child.tick || child.tick.at > at + 1000)) {
			const key = `tick:${++child.counter}`;
			const ownership = { kind: "task", taskId: rt.taskId } as const;
			const task = await tx.createTask(Clock, { run: rt.taskId, key, at }, { ownership });
			child.tick = { key, task, at };
		}
		return {
			status: "sleeping",
			signals: [
				engine.Poke.key(STOP),
				...child.settles.map((key) => durable.SubmissionSettled.key(key)),
				...(child.tick ? [engine.Poke.key(child.tick.key)] : []),
			],
			checkpoint: { phase: "wait" },
		};
	};

	const wait: Step = async (record, rt, context) => {
		const { id } = record.task;
		const conversationId = record.child!;
		const handle = await rt.conversation(conversationId, context);
		const parent = await rt.conversation(rt.conversationId, context);
		if (!handle || !parent) throw new Error("The subagent's conversation is gone");
		if (record.cancel) {
			await handle.abort(context);
			await handle.waitForIdle(context);
			return rt.commit(() => finish("cancelled"), context);
		}
		let before = (await rt.snapshot(docs.ChildDoc, conversationId, context)) as Child;
		if (before.tick && now() - before.tick.at >= timing.lateMs) {
			await change(rt, id, context, async (_r, tx) => {
				skipDowntime(await openChild(engine, tx, conversationId), now(), timing.lateMs);
				return undefined;
			});
			before = (await rt.snapshot(docs.ChildDoc, conversationId, context)) as Child;
		}
		if (before.timeUp && !before.stopped && now() - before.timeUp.at >= timing.timeGraceMs) {
			await change(rt, id, context, async (_r, tx) => {
				(await openChild(engine, tx, conversationId)).stopped = "time";
				return undefined;
			});
		}
		if (before.stopped || (before.timeUp && now() - before.timeUp.at >= timing.timeGraceMs))
			await handle.abort(context);

		const settled = new Set<string>();
		for (const key of before.settles) {
			if (await rt.readSignal(durable.SubmissionSettled, key, context)) settled.add(key);
		}
		const ticked = !!before.tick && !!(await rt.readSignal(engine.Poke, before.tick.key, context));
		const slow = await slowTools(rt, conversationId, context);

		await change(rt, id, context, async (r, tx) => {
			if (r.cancel) return go({ phase: "wait" });
			const child = await openChild(engine, tx, conversationId);
			child.settles = child.settles.filter((key) => !settled.has(key));
			if (ticked) delete child.tick;
			await foldChild(tx, r, { durable, docs, models: rt.models });
			const live = await tx.doc(durable.LiveDoc, conversationId);
			if (child.wrappedUp) r.task.wrappedUp = child.wrappedUp;
			if (!live.run) return ended(r, child, live.runFailure as RunFailure | undefined);

			const { timeoutMs } = r.spec;
			if (timeoutMs > 0 && !child.timeUp && workedMs(child, now()) >= timeoutMs) {
				child.timeUp = { at: now(), turns: live.run.turns };
				child.wrappedUp = "time";
				r.task.wrappedUp = "time";
				await sendToChild(engine, tx, handle, child, {
					text: TIME_UP_MESSAGE,
					to: "task",
					kind: "message",
					taskId: id,
					from: fromMain(rt.conversationId),
				});
			} else {
				const reasons = stalled(engine, child, slow);
				if (reasons.length) {
					const text = stallsText(reasons.map((reason) => stallLine(r.task, reason)));
					await tellMain(engine, tx, parent, { text, kind: "stalled", ...senderOf(r) });
				}
			}
			return sleep(tx, rt, r, child);
		});
	};

	/** What a finished run leads to. */
	const ended = (record: BoardTask, child: Child, failure: RunFailure | undefined): Next => {
		const { spec } = record;
		if (child.stopped === "turns") return finish("failed", turnLimitError(spec.maxTurns));
		if (child.stopped === "time") return finish("interrupted", timeLimitError(spec.timeoutMs));
		if (failure) {
			if (failure.reason === "aborted") return finish("cancelled");
			const cut = failure.reason === "interrupted" || failure.reason === "restart_limit";
			const error = failure.detail ? `${failure.reason}: ${failure.detail}` : failure.reason;
			return finish(cut ? "interrupted" : "failed", error);
		}
		if (!spec.verify) return finish("done");
		record.task.activity = `verifying: ${spec.verify}`;
		return go({ phase: "verify" });
	};

	/** Tool calls that run right now, with their start. */
	const slowTools = async (rt: Rt, id: ConversationId, context: Context) => {
		const live = await rt.snapshot(durable.LiveDoc, id, context);
		const found: { taskId: TaskId; callId: string; name: string; at: number }[] = [];
		for (const slot of live?.tools ?? []) {
			if (slot.taskId === undefined || slot.status === "done" || slot.name === WATCH_TOOL) continue;
			const task = await rt.getTask(slot.taskId, context);
			if (task?.startedAt)
				found.push({ taskId: slot.taskId, callId: slot.callId, name: slot.name, at: task.startedAt });
		}
		return found;
	};

	/** Runs the task's check. A failure goes back to the subagent, up to `verifyRetries` times. */
	const verify: Step = async (record, rt, context) => {
		const { id } = record.task;
		const command = record.spec.verify!;
		const host = await hostOf(rt, context);
		const cwd = await directoryOf(record, host);
		const run = host.shell(command, { cwd, timeoutMs: timing.verifyTimeoutMs });
		let over = false;
		const done = run.done.finally(() => {
			over = true;
		});
		done.catch(() => {});
		while (!over) {
			await Promise.race([done, new Promise<void>((resolve) => void rt.setTimer(resolve, timing.pollMs))]);
			if (!over && (await recordOf(rt, id, context)).cancel) run.stop();
		}
		const outcome = await done;
		// Killed because the host closes: that says nothing about the work. The check runs again.
		if (rt.signal.aborted) throw new Error("aborted");
		await change(rt, id, context, (r) => {
			if (r.cancel) return finish("cancelled");
			const result = verifyResult(command, outcome, r.fixRuns ?? 0);
			r.task.verify = json(result);
			r.task.activity = `verify ${verifyOutcome(result)}`;
			if (result.ok || result.fixRuns >= r.spec.verifyRetries) return finish("done");
			r.fixRuns = result.fixRuns + 1;
			r.next = verifyFixMessage(result);
			return go({ phase: "prompt" });
		});
	};

	const finishRun = async (
		task: { input: RunInput; state: { checkpoint: RunState } },
		rt: Rt,
		context: Context,
	): Promise<void> => {
		const { status, error } = task.state.checkpoint as Extract<RunState, { phase: "finish" }>;
		const id = task.input.taskId;
		const record = await recordOf(rt, id, context);
		for (const owned of await rt.ownedTasks(context)) {
			if (owned.kind === Clock.definition.name) await rt.abortOwned(owned.id, context);
		}
		let { worktree } = record.task;
		let text: string | undefined;
		if (record.child !== undefined) {
			await rt.commit(async (tx) => {
				text = await lastAnswer(tx, durable, record.child!);
				return undefined;
			}, context);
		}
		const max = engine.config().resultMaxChars;
		const problems: string[] = [];
		let resultFile: string | undefined;
		if (worktree && !worktree.removed) {
			try {
				worktree = await workspaceOf(await hostOf(rt, context), record).afterRun(record.task, worktree);
			} catch (err) {
				if (rt.signal.aborted) throw err;
				problems.push(`its changes could not be committed: ${errorText(err)}`);
			}
		}
		if (text && text.length > max) {
			try {
				resultFile = await writeResult(await hostOf(rt, context), record, text);
			} catch (err) {
				if (rt.signal.aborted) throw err;
				problems.push(`the full result could not be written to a file: ${errorText(err)}`);
			}
		}
		const parent = await rt.conversation(rt.conversationId, context);
		await change(rt, id, context, async (r, tx, board) => {
			const t = r.task;
			await foldChild(tx, r, { durable, docs, models: rt.models });
			t.status = status;
			t.endedAt = now();
			delete t.activity;
			if (worktree) t.worktree = json(worktree);
			// Only what this run said: a run that failed at once has no result of its own.
			if (text) t.resultText = truncate(text, max);
			else delete t.resultText;
			if (resultFile) t.resultFile = resultFile;
			else delete t.resultFile;
			const failure = [error, ...problems].filter(Boolean).join("; ");
			if (failure) t.error = failure;
			else delete t.error;
			if (status === "cancelled") t.cancelledBy = r.cancel ?? "user";
			delete r.cancel;
			delete r.fixRuns;
			delete r.run;
			if (parent && !(status === "cancelled" && t.cancelledBy === "agent")) {
				const message = resultMessage(t, max, undefined, { noApply: true });
				// The user stopped it and knows; the agent reads it with the next message.
				if (status === "cancelled") {
					await parent.admit(tx, { type: "write", entry: quietEntry(REPORT_ENTRY, message) });
				} else {
					await tellMain(engine, tx, parent, { text: message, kind: "result", ...senderOf(r), status });
					t.readAt = now();
				}
			}
			// Messages that came too late for this run continue the task.
			if (r.pending.length && status !== "cancelled") requeue(r, r.pending.join("\n\n"));
			r.pending = [];
			await releaseOld(engine, tx, board, rt.conversationId);
			await pump(engine, tx, board, rt.conversationId);
			return ENDED;
		});
	};

	const RunTask = durable.defineTask<RunInput, RunState, null>({
		name: "offload.run",
		version: 1,
		initial: () => ({ phase: "setup" }),
		phases: {
			setup: step(setup),
			prompt: step(prompt),
			wait: step(wait),
			verify: step(verify),
			finish: finishRun,
		},
		async abort(task, rt, context) {
			const id = task.input.taskId;
			const record = await recordOf(rt, id, context).catch(() => undefined);
			if (record?.child !== undefined) await (await rt.conversation(record.child, context))?.abort(context);
			await change(rt, id, context, async (r, tx, board) => {
				if (r?.task.status === "running") {
					r.task.status = "cancelled";
					r.task.cancelledBy = r.cancel ?? "user";
					r.task.endedAt = now();
					delete r.task.activity;
					delete r.cancel;
					delete r.fixRuns;
					delete r.run;
					r.pending = [];
				}
				await pump(engine, tx, board, rt.conversationId);
				return { status: "terminal", outcome: { status: "aborted" } };
			});
		},
	} as TaskDefinition<RunInput, RunState, null, object>);

	/** Wakes a run at a time. A sleep with a deadline of its own would give up the signals it also waits for. */
	const Clock = durable.defineTask<
		{ run: TaskId; key: string; at: number },
		{ phase: "wait" } | { phase: "ring" },
		null
	>({
		name: "offload.clock",
		version: 1,
		initial: () => ({ phase: "wait" }),
		phases: {
			wait: (task, rt, context) => rt.sleepUntil(task.input.at, { phase: "ring" }, context),
			ring: (task, rt, context) =>
				rt.commit(async (tx) => {
					await tx.signal(task.input.run, engine.Poke, task.input.key, {});
					return ENDED;
				}, context),
		},
		abort: (_task, rt, context) => rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});

	/** Removes the worktree of a finished task. A continuation waits for it. */
	const Release = durable.defineTask<RunInput, { phase: "run" }, null>({
		name: "offload.release",
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			async run(task, runtime, context) {
				const rt = runtime as unknown as Rt;
				const id = task.input.taskId;
				const record = await recordOf(rt, id, context);
				let info = record.task.worktree;
				try {
					if (info && !info.removed) info = await workspaceOf(await hostOf(rt, context), record).release(info);
				} catch (err) {
					if (rt.signal.aborted) throw err;
					// It stays; a later release tries again.
					rt.report(err);
				}
				await change(rt, id, context, (r) => {
					if (info) r.task.worktree = json(info);
					delete r.release;
					return ENDED;
				});
			},
		},
		abort: (task, rt, context) =>
			rt.commit(async (tx) => {
				const record = (await openBoard(engine, tx, rt.conversationId)).tasks[task.input.taskId];
				if (record) delete record.release;
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context),
	});

	/** Runs between two turns of a subagent that reached its limit: asks it to wrap up, or ends the run. */
	const Limit = durable.defineTask<{ step: "wrap-up" | "stop"; by: "turns" | "time" }, { phase: "run" }, object>({
		name: "offload.limit",
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			async run(task, rt, context) {
				const { by, step: what } = task.input;
				const handle = await rt.conversation(rt.conversationId, context);
				await rt.commit(async (tx) => {
					const child = await openChild(engine, tx, rt.conversationId);
					if (what === "stop") {
						child.stopped ??= by;
						return { status: "terminal", outcome: { status: "completed", result: { terminate: true } } };
					}
					child.wrappedUp = by;
					const text = WRAP_UP_MESSAGE;
					if (handle)
						await sendToChild(engine, tx, handle, child, {
							text,
							to: "task",
							kind: "message",
							taskId: child.taskId,
							from: fromMain(child.parentId),
						});
					return { status: "terminal", outcome: { status: "completed", result: {} } };
				}, context);
			},
		},
		abort: (_task, rt, context) => rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});

	/** Asks after each step of a subagent whether it is at its limit. */
	const limits = durable.hook(durable.GenerationTask, {
		async afterTools(_assistant, _results, api, context) {
			const child = (await api.snapshot(docs.ChildDoc, api.conversationId, context)) as Child | undefined;
			if (!child?.taskId) return undefined;
			const board = await api.snapshot(docs.BoardDoc, child.parentId, context);
			const spec = board?.tasks[child.taskId]?.spec;
			const turns = (await api.snapshot(durable.LiveDoc, api.conversationId, context))?.run?.turns ?? 0;
			if (!spec) return undefined;
			// Asked to wrap up at the time limit: the turn under way and one more, then it is over.
			const late = child.timeUp && turns > child.timeUp.turns + 1;
			const what = late ? "stop" : turnLimitStep(turns, spec, child.wrappedUp === "turns");
			if (!what || (what === "wrap-up" && child.timeUp)) return undefined;
			const by: "time" | "turns" = late ? "time" : "turns";
			return { tasks: [durable.hookTask(Limit, { step: what, by })] };
		},
	});

	return { RunTask, Clock, Release, Limit, limits };
}

const asAccess = (rt: Rt) => ({
	// A phase's commit decides the next state; one that only reads or edits returns none.
	commit: async <T>(fn: (tx: Tx) => T | Promise<T>, context: Context): Promise<T> => {
		let result: T;
		await rt.commit(async (tx) => {
			result = await fn(tx);
			return undefined;
		}, context);
		return result!;
	},
	conversation: rt.conversation.bind(rt),
	snapshot: rt.snapshot.bind(rt) as never,
	waitForTask: rt.waitForTask.bind(rt),
	models: rt.models,
});

/** Milliseconds until a limit or a stall may be due. Infinity: nothing to look at. */
function nextLook(engine: Engine, record: BoardTask, child: Child): number {
	const { stallToolMinutes, stallIdleMinutes } = engine.config();
	const { timing } = engine;
	const looks = [Number.POSITIVE_INFINITY];
	if (child.timeUp) looks.push(child.timeUp.at + timing.timeGraceMs - now());
	else if (record.spec.timeoutMs > 0) {
		const left = record.spec.timeoutMs - workedMs(child, now());
		// The clock stands still in `watch`.
		looks.push(child.watching.calls.length ? Math.max(left, timing.watchedMs) : left);
	}
	if (stallToolMinutes > 0) looks.push((stallToolMinutes * MINUTE) / 2);
	if (stallIdleMinutes > 0) looks.push((stallIdleMinutes * MINUTE) / 2);
	// Often enough to tell how long nothing could run (`skipDowntime`).
	if (Number.isFinite(Math.min(...looks))) looks.push(timing.lookMs);
	// It works on something the engine did not send, such as a message the user typed there.
	if (!child.settles.length) looks.push(timing.busyMs);
	return Math.min(...looks);
}

/** New reasons to think that a subagent is stuck. Each is given once. */
function stalled(
	engine: Engine,
	child: Child,
	running: readonly { taskId: TaskId; callId: string; name: string; at: number }[],
): string[] {
	const { stallToolMinutes, stallIdleMinutes } = engine.config();
	const reasons: string[] = [];
	if (stallToolMinutes > 0) {
		for (const tool of running) {
			const ms = now() - Math.max(tool.at, child.resumedAt ?? 0);
			if (ms < stallToolMinutes * MINUTE || child.reported.includes(tool.taskId)) continue;
			child.reported.push(tool.taskId);
			const summary = child.open.find((c) => c.id === tool.callId)?.summary ?? "";
			reasons.push(toolStallReason(`${tool.name} ${summary}`, ms));
		}
	}
	const idle = now() - child.progressAt;
	if (
		stallIdleMinutes > 0 &&
		!child.idleReported &&
		!child.watching.calls.length &&
		idle >= stallIdleMinutes * MINUTE
	) {
		child.idleReported = true;
		reasons.push(idleStallReason(idle));
	}
	return reasons;
}

/** Removes the worktrees of finished tasks beyond `maxRetained`. Writes tables. */
async function releaseOld(engine: Engine, tx: Tx, board: Board, parentId: ConversationId): Promise<void> {
	const finished = Object.values(board.tasks).filter(
		(r) => r.task.worktree && !r.task.worktree.removed && !isActive(r.task.status) && r.release === undefined,
	);
	const excess = releasable(
		finished.map((r) => json(r.task)),
		engine.config().maxRetained,
	);
	for (const { id } of excess) board.tasks[id]!.release = await engine.createRelease(tx, { taskId: id }, parentId);
}

async function writeResult(host: WorkHost, record: BoardTask, text: string): Promise<string> {
	const { task } = record;
	const dir = path.join(await host.tempRoot(), "pi-offload", "results");
	await host.mkdir(dir);
	const file = path.join(dir, `${task.id}-${record.seed}-run${task.runs}.md`);
	await host.writeFile(file, `# ${task.id}: ${task.title}\n\n${text}\n`);
	return file;
}

/**
 * Sets up a subagent's conversation as pi-durable's own hosts do: the main agent's extensions without
 * the tools for delegating, and the model, directory and tools of the task.
 */
async function configureChild(
	engine: Engine,
	rt: Rt,
	id: ConversationId,
	{ cwd, spec }: { cwd: string; spec: BoardTask["spec"] },
	context: Context,
): Promise<void> {
	const { durable, mainExtension, childExtension, searchExtension } = engine;
	const main = await rt.agent(context);
	const names = (e: { tools?: readonly { name: string }[] }) => (e.tools ?? []).map((t) => t.name);
	const ours = new Set([mainExtension.name, childExtension.name, searchExtension.name]);
	const inherited = main.extensions.filter((e) => !ours.has(e.name));
	const has = new Set(inherited.flatMap(names));
	const search = names(searchExtension).filter((name) => spec.tools?.includes(name) && !has.has(name));
	const own = [...names(childExtension), ...search];
	const extensions = [...(search.length ? [searchExtension] : []), ...inherited, childExtension];
	const known = new Set([...has, ...own]);
	let tools = spec.tools?.filter((name) => known.has(name));
	if (spec.tools?.length && !tools?.length) {
		throw new Error(`None of the agent's tools exist here: ${spec.tools.join(", ")}`);
	}
	if (tools || spec.disallowedTools?.length) {
		tools = [...(tools ?? [...known]), ...own].filter((name) => !spec.disallowedTools?.includes(name));
	}
	await rt.commit(async (tx) => {
		await durable.configure(tx, id, {
			extensions,
			cwd,
			...(spec.model && { model: spec.model }),
			...(spec.thinkingLevel && { thinkingLevel: spec.thinkingLevel }),
		});
		const state = await tx.doc(durable.AgentDoc, id);
		if (tools) state.tools = [...new Set(tools)];
		// The child's own tools are deferred, so a main agent that has the extension is not offered them.
		const offered = state.modelTools;
		if (Array.isArray(offered)) state.modelTools = [...new Set([...offered, ...own])];
		else state.modelTools = { ...offered, add: [...new Set([...(offered?.add ?? []), ...own])] };
		return undefined;
	}, context);
}
