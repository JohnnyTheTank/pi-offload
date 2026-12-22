/**
 * The state every part of the durable engine shares, and the steps that change it inside a commit.
 *
 * Rules of a commit in pi-durable that shape this code: table reads, signals and the one admission of
 * a message come before the first table write (creating a task or a conversation); documents may be
 * read and changed at any time.
 */
import type { AgentDefinition } from "../core/agents.ts";
import type { OffloadConfig } from "../core/config.ts";
import { reportsText } from "../core/texts.ts";
import type { ScratchpadAuthor, ScratchpadEntry, TaskStatus } from "../core/types.ts";
import type { Board, BoardTask, Child, Docs, TaskSpec } from "./docs.ts";
import type {
	Access,
	Admitting,
	AnyExtension,
	Context,
	ConversationId,
	DurableModule,
	InputDraft,
	Models,
	Runtime,
	TaskId,
	Tx,
} from "./runtime.ts";

/** A message pi-offload sends into a conversation. */
export interface Outgoing {
	text: string;
	to: "main" | "task";
	/** What it is: a task's prompt or message, a result, a report from a running task, a stall notice. */
	kind: "prompt" | "message" | "result" | "report" | "stalled";
	/** The task it is about. */
	taskId?: string;
	/** The sender's conversation and title (a subagent's, or the main one), for hosts that show who a message is from. */
	from?: { conversationId: ConversationId; title: string };
	/** How the task ended, with a result. */
	status?: TaskStatus;
}

/** What a host with its own way of creating agents replaces. */
export interface HostHooks {
	/**
	 * Sets up the subagent's conversation before each run, instead of `configure()`. Runs again after a
	 * crash, so it must be safe to repeat.
	 */
	prepare?(setup: ChildSetup, access: Access & { models: Models }, context: Context): Promise<void>;
	/**
	 * The host loads a model only once a conversation uses it, so `delegate` cannot tell whether a model
	 * exists. `prepare` then checks it, and the task fails if it is missing.
	 */
	loadsModelsOnUse?: boolean;
	/** Content (and entry) of a message, e.g. with an author. Default: the text. */
	draft?(message: Outgoing): Pick<InputDraft, "content" | "entry">;
}

export interface ChildSetup {
	conversationId: ConversationId;
	parentId: ConversationId;
	taskId: string;
	title: string;
	/** Where the subagent works: the task's directory, or its worktree. */
	cwd: string;
	spec: TaskSpec;
	/** False when the conversation has had a run already. */
	first: boolean;
}

export interface Engine {
	runtime: Runtime;
	durable: DurableModule;
	docs: Docs;
	/** Wakes a run: its clock went off, or it was cancelled. */
	Poke: ReturnType<DurableModule["defineSignal"]>;
	config(): OffloadConfig;
	agents(): readonly AgentDefinition[];
	host: HostHooks;
	timing: Timing;
	/** Set once the tasks and extensions exist. */
	createRun(tx: Tx, input: { taskId: string }, parentId: ConversationId): Promise<TaskId>;
	createRelease(tx: Tx, input: { taskId: string }, parentId: ConversationId): Promise<TaskId>;
	/** `grep`, `find` and `ls`, for agents that name them. */
	searchExtension: AnyExtension;
	childExtension: AnyExtension;
	mainExtension: AnyExtension;
}

/** Time spans; tests shorten them. */
export interface Timing {
	timeGraceMs: number;
	verifyTimeoutMs: number;
	/** How often a running check or `watch` looks for a cancel or a message. */
	pollMs: number;
	/** A look at a subagent that works on something the engine did not send. */
	busyMs: number;
	/** How often a run looks at a subagent in `watch`, at most. */
	watchedMs: number;
	/** How often a run with a limit is looked at, at least. */
	lookMs: number;
	/** A look that comes this much too late means that nothing could run before it. */
	lateMs: number;
}

export const STOP = "stop";

export const now = () => Date.now();

export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function openBoard(engine: Engine, tx: Tx, parentId: ConversationId): Promise<Board> {
	return tx.doc(engine.docs.BoardDoc, parentId);
}

export async function openChild(engine: Engine, tx: Tx, id: ConversationId): Promise<Child> {
	return tx.doc(engine.docs.ChildDoc, id);
}

/**
 * Runs that ended without saying so (a fault in pi-offload, or cut off too often by restarts) free
 * their slot here. Reads tables.
 */
export async function reconcile(tx: Tx, board: Board): Promise<void> {
	for (const record of Object.values(board.tasks)) {
		if (record.task.status !== "running") continue;
		const run = record.run === undefined ? undefined : await tx.task(record.run);
		if (run && run.state.status !== "terminal" && run.state.status !== "completing") continue;
		record.task.status = "interrupted";
		record.task.endedAt = now();
		record.task.error = "its run ended unexpectedly";
		delete record.task.activity;
		delete record.cancel;
	}
}

/** Starts queued tasks while there are free slots. Writes tables: the last step of a commit. */
export async function pump(engine: Engine, tx: Tx, board: Board, parentId: ConversationId): Promise<void> {
	const records = Object.values(board.tasks);
	let running = records.filter((r) => r.task.status === "running").length;
	for (const record of records) {
		if (running >= engine.config().maxConcurrent) return;
		const { task } = record;
		if (task.status !== "queued") continue;
		running++;
		task.status = "running";
		task.startedAt = now();
		task.activity = task.runs ? "continuing…" : "starting…";
		delete task.endedAt;
		delete task.readAt;
		delete record.cancel;
		record.run = await engine.createRun(tx, { taskId: task.id }, parentId);
	}
}

/** Puts a finished task back in the queue with a message. */
export function requeue(record: BoardTask, message: string): void {
	record.next = message;
	record.task.status = "queued";
	record.task.activity = "continuing…";
	delete record.task.error;
	delete record.task.cancelledBy;
}

export function draftOf(engine: Engine, message: Outgoing): Pick<InputDraft, "content" | "entry"> {
	if (engine.host.draft) return engine.host.draft(message);
	if (message.to === "task") return { content: message.text };
	const data = { kind: message.kind, ...(message.taskId && { taskId: message.taskId }) };
	return { content: message.text, entry: { kind: REPORT_ENTRY, data } };
}

/** The kind of an entry in the main conversation that reports on tasks. */
export const REPORT_ENTRY = "offload.report";

/** Tells the main agent something: it answers now, or after its current step. The commit's admission. */
export async function tellMain(engine: Engine, tx: Tx, parent: Admitting, message: Omit<Outgoing, "to">) {
	await parent.admit(tx, {
		type: "input",
		whenBusy: "steer",
		onAbort: "keep",
		...draftOf(engine, { ...message, to: "main" }),
	});
}

/**
 * Sends a message to a working subagent. False when it is not working, and nothing is sent. The run
 * waits for the answer. The commit's admission.
 */
export async function sendToChild(
	engine: Engine,
	tx: Tx,
	handle: Admitting,
	child: Child,
	message: Outgoing,
): Promise<boolean> {
	const key = `settled:${child.counter + 1}`;
	try {
		await handle.admit(tx, {
			type: "input",
			whenBusy: "steer",
			whenIdle: "reject",
			notify: { taskId: child.run, key },
			...draftOf(engine, message),
		});
	} catch (err) {
		if (err instanceof engine.durable.ConversationIdle) return false;
		throw err;
	}
	child.counter++;
	child.settles.push(key);
	return true;
}

/** An entry that puts text into a conversation without asking for an answer. */
export const quietEntry = (kind: string, text: string) => ({
	kind,
	model: [{ role: "user" as const, content: [{ type: "text" as const, text }], timestamp: now() }],
});

/** Whose message to the main agent it is. */
export const senderOf = ({ task, child }: Pick<BoardTask, "task" | "child">): Pick<Outgoing, "taskId" | "from"> => ({
	taskId: task.id,
	...(child !== undefined && { from: { conversationId: child, title: task.title } }),
});

/** Whose message to a subagent it is. */
export const fromMain = (conversationId: ConversationId) => ({ conversationId, title: "main" });

export const authorOf = (id: string, title: string): ScratchpadAuthor => ({ kind: "task", id, title });

export const reportOf = (entry: ScratchpadEntry) => reportsText([entry]);
