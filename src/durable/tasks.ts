/** Starts, steers, cancels and lists the tasks of one conversation. The tools and the host use the same methods. */
import { randomBytes } from "node:crypto";
import path from "node:path";
import { type AgentDefinition, findAgent } from "../core/agents.ts";
import { isActive, normalizeId, STEER_REMINDER } from "../core/limits.ts";
import { chooseModel, MODEL_TIERS, type ModelChoice } from "../core/model-spec.ts";
import {
	createEntry,
	filterEntries,
	isFor,
	readerOf,
	type ScratchpadFilter,
	type ScratchpadWrite,
	seenAfterReading,
	unreadEntries,
} from "../core/scratchpad.ts";
import { answeredText, newNotesText, unknownAgentText, unknownTaskText } from "../core/texts.ts";
import { type DelegateInput, SCRATCHPAD_WRITES_MAX, SCRATCHPAD_WRITES_WINDOW_MS } from "../core/tool-specs.ts";
import type {
	Actor,
	ScratchpadAuthor,
	ScratchpadEntry,
	Task,
	TaskStatus,
	ThinkingLevel,
	TranscriptEntry,
} from "../core/types.ts";
import { type Board, type BoardTask, json, type ModelRef, type TaskSpec } from "./docs.ts";
import {
	type Engine,
	fromMain,
	now,
	openBoard,
	openChild,
	pump,
	quietEntry,
	reconcile,
	reportOf,
	requeue,
	STOP,
	senderOf,
	sendToChild,
	tellMain,
} from "./engine.ts";
import { foldChild, NOTE_ENTRY, readTranscript } from "./fold.ts";
import type { Access, Context, ConversationId, Models, TaskId } from "./runtime.ts";

/** What the main agent runs on: the default for its tasks. */
export interface MainAgent {
	model?: ModelRef;
	thinkingLevel?: ThinkingLevel;
	cwd: string;
}

/** Calls remembered, so one that runs again after a crash does nothing twice. */
const CALLS_MAX = 100;

export class DurableTasks {
	constructor(
		private readonly engine: Engine,
		private readonly access: Access,
		readonly parentId: ConversationId,
		private readonly models?: Models,
	) {}

	/** Queue a task; it starts as soon as a slot is free. */
	async start(input: DelegateInput, main: MainAgent, context: Context, call?: TaskId): Promise<Task> {
		const { engine } = this;
		const config = engine.config();
		const agents = engine.agents();
		const agentName = input.agent?.trim() || config.defaultAgent;
		const agent = findAgent({ agents: [...agents] }, agentName);
		if (!agent) throw new Error(unknownAgentText(agentName, agents));
		const { model, thinkingLevel } = this.choose(input, main, agent);
		const spec: TaskSpec = {
			model,
			thinkingLevel,
			tools: agent.tools,
			disallowedTools: agent.disallowedTools,
			systemPrompt: agent.systemPrompt,
			promptMode: agent.promptMode,
			maxTurns: agent.maxTurns ?? config.maxTurns,
			graceTurns: config.graceTurns,
			timeoutMs: config.timeoutMinutes * 60_000,
			isolation: input.isolation ?? agent.isolation ?? "none",
			verify: input.verify?.trim() || agent.verify,
			verifyRetries: config.verifyRetries,
		};
		const label = model && `${model.provider}/${model.modelId}${thinkingLevel ? `:${thinkingLevel}` : ""}`;
		return this.once(call, context, async (tx, board) => {
			await reconcile(tx, board);
			const task: Task = {
				id: `t${++board.counter}`,
				title: input.title.trim() || "task",
				prompt: input.task,
				cwd: input.cwd ? path.resolve(main.cwd, input.cwd) : main.cwd,
				agent: agent.name,
				modelLabel: label,
				status: "queued",
				createdAt: now(),
				toolCalls: 0,
				turns: 0,
				usage: { input: 0, output: 0, cost: 0 },
				runs: 0,
				steers: [],
			};
			const record: BoardTask = { task, spec, seed: randomBytes(4).toString("hex"), pending: [], writes: [] };
			board.tasks[task.id] = json(record);
			await pump(engine, tx, board, this.parentId);
			return board.tasks[task.id]!.task;
		});
	}

	/** Model and thinking level of a task; see `chooseModel` for the order. */
	private choose(
		input: Pick<DelegateInput, "model" | "thinking" | "tier">,
		main: Pick<MainAgent, "model" | "thinkingLevel">,
		agent?: AgentDefinition,
	): ModelChoice<ModelRef> {
		const { subagentModel, models } = this.engine.config();
		return chooseModel<ModelRef>(
			{
				main: { model: main.model, thinkingLevel: main.thinkingLevel },
				configured: subagentModel,
				tiers: models,
				agent,
				input,
			},
			(provider, modelId) =>
				!this.models || this.engine.host.loadsModelsOnUse || this.models.getModel(provider, modelId)
					? { provider, modelId }
					: undefined,
		);
	}

	/** What each tier runs on right now, e.g. `fast: google/gemini-flash:low`. */
	tierLabels(main: Pick<MainAgent, "model" | "thinkingLevel">): string[] {
		return MODEL_TIERS.map((tier) => {
			try {
				const { model, thinkingLevel } = this.choose({ tier }, main);
				if (!model) return `${tier}: the main model`;
				return `${tier}: ${model.provider}/${model.modelId}${thinkingLevel ? `:${thinkingLevel}` : ""}`;
			} catch (err) {
				return `${tier}: not available (${(err as Error).message})`;
			}
		});
	}

	/** All tasks, oldest first, with the numbers of running ones brought up to date. */
	async list(context: Context): Promise<Task[]> {
		const { engine } = this;
		return this.access.commit(async (tx) => {
			const board = await openBoard(engine, tx, this.parentId);
			await reconcile(tx, board);
			for (const record of Object.values(board.tasks)) {
				if (record.task.status !== "running") continue;
				await foldChild(tx, record, { durable: engine.durable, docs: engine.docs, models: this.models });
			}
			await pump(engine, tx, board, this.parentId);
			return Object.values(board.tasks).map((r) => json(r.task));
		}, context);
	}

	async get(id: string, context: Context): Promise<Task> {
		const tasks = await this.list(context);
		const task = tasks.find((t) => t.id === normalizeId(id));
		if (!task)
			throw new Error(
				unknownTaskText(
					id,
					tasks.map((t) => t.id),
				),
			);
		return task;
	}

	/** The main agent has seen the task's result. */
	async markRead(id: string, context: Context): Promise<void> {
		await this.access.commit(async (tx) => {
			const task = (await openBoard(this.engine, tx, this.parentId)).tasks[normalizeId(id)]?.task;
			if (task && !isActive(task.status)) task.readAt ??= now();
		}, context);
	}

	/** The last `limit` transcript entries of a task. */
	async transcript(id: string, limit: number, context: Context): Promise<TranscriptEntry[]> {
		const record = await this.record(id, context);
		const { child } = record;
		if (child === undefined) return [{ kind: "prompt", text: record.task.prompt, at: record.task.createdAt }];
		return this.access.commit((tx) => readTranscript(tx, this.engine.durable, child, limit), context);
	}

	/**
	 * Send a message to a task. Running: injected before its next step. Queued: added to its prompt.
	 * Finished: the subagent continues with its full context. `before`: its status when it was sent.
	 */
	async steer(
		id: string,
		message: string,
		context: Context,
		call?: TaskId,
	): Promise<{ task: Task; before: TaskStatus }> {
		const { engine } = this;
		const text = message.trim();
		if (!text) throw new Error("Empty message");
		const { child } = await this.record(id, context);
		const handle = child === undefined ? undefined : await this.access.conversation(child, context);
		return this.once(call, context, async (tx, board) => {
			await reconcile(tx, board);
			const record = board.tasks[normalizeId(id)]!;
			const { task } = record;
			const before = task.status;
			if (before === "queued") {
				const added = `\n\nAdditional instruction: ${text}`;
				if (record.next !== undefined) record.next += added;
				else task.prompt += added;
			} else if (before === "running") {
				const state = child === undefined ? undefined : await openChild(engine, tx, child);
				const reminded = `${text}\n\n${STEER_REMINDER}`;
				const from = fromMain(this.parentId);
				const out = { text: reminded, to: "task", kind: "message", taskId: task.id, from } as const;
				// Between two runs (it starts, or its check runs) nobody takes the message: it waits for the next prompt.
				if (!handle || !state || !(await sendToChild(engine, tx, handle, state, out))) record.pending.push(text);
			} else requeue(record, text);
			task.steers.push(text);
			// A message to a task that asked something is its answer.
			delete task.question;
			await pump(engine, tx, board, this.parentId);
			return { task, before };
		});
	}

	/** Cancel a queued or running task and wait until it has stopped. A finished one stays as it is. */
	async cancel(id: string, by: Actor, context: Context): Promise<Task> {
		await this.record(id, context);
		const run = await this.access.commit(async (tx) => {
			const board = await openBoard(this.engine, tx, this.parentId);
			await reconcile(tx, board);
			const record = board.tasks[normalizeId(id)]!;
			const { task } = record;
			if (task.status === "queued") {
				task.status = "cancelled";
				task.cancelledBy = by;
				task.endedAt = now();
				delete task.activity;
				delete record.next;
				return undefined;
			}
			if (task.status !== "running") return undefined;
			record.cancel = by;
			task.activity = "cancelling…";
			await tx.signal(record.run!, this.engine.Poke, STOP, {});
			return record.run;
		}, context);
		if (run !== undefined) await this.access.waitForTask(run, context);
		return json((await this.record(id, context)).task);
	}

	async cancelAll(by: Actor, context: Context): Promise<Task[]> {
		const active = (await this.list(context)).filter((t) => isActive(t.status));
		return Promise.all(active.map((t) => this.cancel(t.id, by, context)));
	}

	/**
	 * Write to the scratchpad. Working tasks it is meant for get it before their next step; the main
	 * agent is told at once when it is addressed.
	 */
	async write(
		author: ScratchpadAuthor,
		input: ScratchpadWrite,
		context: Context,
		call?: TaskId,
	): Promise<{ entry: ScratchpadEntry; deliveredTo: string[] }> {
		const { engine } = this;
		const parent = await this.access.conversation(this.parentId, context);
		const self = readerOf(author);
		const entry = await this.once(call, context, async (tx, board) => {
			const writer = author.kind === "task" ? board.tasks[author.id] : undefined;
			if (writer) countWrite(writer);
			const note = json(createEntry((board.notes.at(-1)?.seq ?? 0) + 1, author, input));
			board.notes.push(note);
			if (writer && note.question) writer.task.question = { seq: note.seq, text: note.text, to: note.to ?? ["main"] };
			if (parent && author.kind === "task") {
				if (note.to?.includes("main")) {
					const from = writer ? senderOf(writer) : { taskId: author.id };
					await tellMain(engine, tx, parent, { text: reportOf(note), kind: "report", ...from });
				} else if (!note.to?.length) {
					// The main agent reads it when it is its turn anyway.
					await parent.admit(tx, { type: "write", entry: quietEntry(NOTE_ENTRY, newNotesText([note])) });
				}
				if (isFor(note, "main")) board.seen.main = note.seq;
			}
			for (const id of note.to ?? []) {
				const asked = board.tasks[id];
				if (!asked?.task.question || id === self) continue;
				if (asked.task.status === "done") requeue(asked, answeredText(json(asked.task.question), note));
				if (asked.task.status !== "done") delete asked.task.question;
			}
			await pump(engine, tx, board, this.parentId);
			return note;
		});
		const deliveredTo = parent && author.kind === "task" && isFor(entry, "main") ? ["main"] : [];
		if (engine.config().scratchpad === "push") {
			for (const id of await this.workingReaders(entry, self, context)) {
				if (await this.deliverNotes(id, context)) deliveredTo.push(id);
			}
		}
		return { entry, deliveredTo };
	}

	private async workingReaders(entry: ScratchpadEntry, self: string, context: Context): Promise<string[]> {
		return Object.values((await this.board(context)).tasks)
			.map((r) => r.task)
			.filter((t) => t.status === "running" && t.id !== self && isFor(entry, t.id))
			.map((t) => t.id);
	}

	/** Puts what a task has not read into its conversation. It starts no run and asks for no answer. */
	private async deliverNotes(id: string, context: Context): Promise<boolean> {
		const { child } = await this.record(id, context);
		const handle = child === undefined ? undefined : await this.access.conversation(child, context);
		// It has not started: it gets the notes with its prompt.
		if (!handle) return true;
		return this.access.commit(async (tx) => {
			const board = await openBoard(this.engine, tx, this.parentId);
			const unread = unreadEntries(board.notes, board.seen[id] ?? 0, id);
			if (board.tasks[id]?.task.status !== "running") return false;
			if (!unread.length) return true;
			board.seen[id] = unread.at(-1)!.seq;
			await handle.admit(tx, { type: "write", entry: quietEntry(NOTE_ENTRY, newNotesText(json(unread))) });
			return true;
		}, context);
	}

	/** Scratchpad entries for a reader (a task id or "main"), who has seen them then. */
	async read(
		reader: string,
		filter: ScratchpadFilter,
		context: Context,
	): Promise<{ entries: ScratchpadEntry[]; total: number; empty: boolean }> {
		return this.access.commit(async (tx) => {
			const board = await openBoard(this.engine, tx, this.parentId);
			const notes = json(board.notes);
			const entries = filterEntries(notes, filter);
			const seen = seenAfterReading(entries, unreadEntries(notes, board.seen[reader] ?? 0, reader), filter);
			if (seen !== undefined && seen > (board.seen[reader] ?? 0)) board.seen[reader] = seen;
			const { limit: _, ...rest } = filter;
			return { entries, total: filterEntries(notes, rest).length, empty: !notes.length };
		}, context);
	}

	private async board(context: Context): Promise<Board> {
		const board = await this.access.snapshot(this.engine.docs.BoardDoc, this.parentId, context);
		return (board as Board | undefined) ?? { counter: 0, tasks: {}, notes: [], seen: {}, calls: [] };
	}

	/** The state of a task's subagent, for hosts that show it. */
	async child(id: string, context: Context): Promise<ConversationId | undefined> {
		return (await this.record(id, context)).child;
	}

	private async record(id: string, context: Context): Promise<BoardTask> {
		const { tasks } = await this.board(context);
		const record = tasks[normalizeId(id)];
		if (!record) throw new Error(unknownTaskText(id, Object.keys(tasks)));
		return record;
	}

	/** One change of the board. A tool call that runs again after a crash gets the result of the first time. */
	private once<T>(
		call: TaskId | undefined,
		context: Context,
		change: (tx: Parameters<Parameters<Access["commit"]>[0]>[0], board: Board) => Promise<T>,
	): Promise<T> {
		return this.access.commit(async (tx) => {
			const board = await openBoard(this.engine, tx, this.parentId);
			const id = String(call);
			const done = call === undefined ? undefined : board.calls.find((c) => c.id === id);
			if (done) return JSON.parse(done.result) as T;
			const result = json(await change(tx, board));
			if (call !== undefined) {
				board.calls.push({ id, result: JSON.stringify(result) });
				if (board.calls.length > CALLS_MAX) board.calls.splice(0, board.calls.length - CALLS_MAX);
			}
			return result;
		}, context);
	}
}

/** Throws when a task wrote too much lately; otherwise counts the write. */
function countWrite(record: BoardTask): void {
	const recent = record.writes.filter((at) => now() - at < SCRATCHPAD_WRITES_WINDOW_MS);
	if (recent.length >= SCRATCHPAD_WRITES_MAX) {
		throw new Error(
			`Scratchpad limit reached (${SCRATCHPAD_WRITES_MAX} entries in ${SCRATCHPAD_WRITES_WINDOW_MS / 60_000} minutes). Write less often: collect findings and report them together.`,
		);
	}
	record.writes = [...recent, now()];
}
