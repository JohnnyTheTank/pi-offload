/**
 * UI-free core: queues, runs and controls background subagent tasks.
 *
 * The manager talks to subagents only through `SubagentHandle`, so tests can plug in a fake and
 * SDK hosts can drive it directly. It knows nothing about pi's TUI.
 */
import { EventEmitter } from "node:events";
import type {
	Actor,
	SessionFactory,
	SubagentEvent,
	SubagentHandle,
	Task,
	TaskQuestion,
	TaskSpec,
	TaskStatus,
	TranscriptEntry,
	UsageReport,
	WorkspaceProvider,
} from "./types.ts";

export interface TaskManagerOptions {
	createSession: SessionFactory;
	/** Subagents running at the same time. Default 4. */
	maxConcurrent?: number;
	/** Finished tasks whose sessions stay loaded. Older ones are released (resumable if saved). Default 20. */
	maxRetained?: number;
	/** Needed for tasks with `isolation: "worktree"`. */
	workspace?: WorkspaceProvider;
	/** Transcript entries kept per task. Default 2000. */
	transcriptLimit?: number;
	/** Loads the transcript of a restored task from its saved session. */
	loadTranscript?: (task: Readonly<Task>) => TranscriptEntry[];
}

export interface TaskManagerEvents {
	/** A task was added. */
	created: [task: Task];
	/** A run started (first run or continuation). */
	started: [task: Task];
	/** Any change: status, activity, usage... */
	update: [task: Task];
	/** A run ended (done, failed or cancelled). Fires again after each continuation. */
	finished: [task: Task];
	/** A message was sent to the task. */
	steered: [task: Task, message: string, by: Actor];
	/** One model call of a subagent. */
	usage: [task: Task, report: UsageReport];
	/** A transcript entry was added. */
	transcript: [task: Task, entry: TranscriptEntry];
	/** The main agent got the task's result (see `markRead`). */
	read: [task: Task];
}

export class TaskError extends Error {
	constructor(
		message: string,
		readonly code: "unknown_task" | "empty_message" | "not_resumable" | "no_workspace" | "busy",
	) {
		super(message);
		this.name = "TaskError";
	}
}

/**
 * Sent once when a run reaches its turn limit, after a turn with tool calls: the next model call is
 * certain then, and the request arrives with it. Sent after a final answer, it would start another
 * turn and replace the report.
 */
export const WRAP_UP_MESSAGE =
	"You have reached your turn limit. Stop working now: make no more tool calls and write your final report, including what is left undone.";

interface Entry {
	task: Task;
	spec: TaskSpec;
	handle?: SubagentHandle;
	/** Set while a session is being created. */
	starting?: Promise<void>;
	/** Text for the next run when the task is queued again for a continuation. */
	pending?: { text: string; kind: "continue" };
	transcript: TranscriptEntry[];
	transcriptLoaded: boolean;
	runTurns: number;
	wrapUpSent: boolean;
	/** Why the manager aborted the current run (turn limit, timeout). */
	stopReason?: string;
	timer?: NodeJS.Timeout;
	/** Resolves when the last finish (including worktree commit) is complete. */
	finishing?: Promise<void>;
	/** Set while the session is disposed and the worktree released. */
	releasing?: Promise<void>;
	/** A cancel (or shutdown) arrived; a run that has not begun yet must not begin. */
	cancelRequested?: boolean;
	/** Steers waiting to continue this task: its session must not be released meanwhile. */
	continuing: number;
}

/** How long a steer waits for a run that is just ending before it gives up. */
const SETTLE_WAIT_MS = 15_000;

export class TaskManager extends EventEmitter<TaskManagerEvents> {
	private _maxConcurrent: number;
	private _maxRetained: number;
	private readonly options: TaskManagerOptions;
	private readonly transcriptLimit: number;
	private readonly entries = new Map<string, Entry>();
	private counter = 0;
	/** Set during shutdown(): nothing new is launched. */
	private closing = false;

	constructor(options: TaskManagerOptions) {
		super();
		this.options = options;
		this._maxConcurrent = Math.max(1, options.maxConcurrent ?? 4);
		this._maxRetained = Math.max(0, options.maxRetained ?? 8);
		this.transcriptLimit = Math.max(50, options.transcriptLimit ?? 2000);
	}

	get maxConcurrent(): number {
		return this._maxConcurrent;
	}

	get maxRetained(): number {
		return this._maxRetained;
	}

	/** Change limits at runtime, e.g. after loading config files. Queued tasks start if slots opened. */
	configure(limits: { maxConcurrent?: number; maxRetained?: number }): void {
		if (limits.maxConcurrent !== undefined) this._maxConcurrent = Math.max(1, limits.maxConcurrent);
		if (limits.maxRetained !== undefined) this._maxRetained = Math.max(0, limits.maxRetained);
		this.pump();
		void this.release();
	}

	/** Queue a task; it starts as soon as a slot is free. Returns immediately. */
	start(spec: TaskSpec): Task {
		if (spec.isolation === "worktree" && !this.options.workspace) {
			throw new TaskError("Worktree isolation is not available in this host", "no_workspace");
		}
		const task: Task = {
			id: `t${++this.counter}`,
			title: spec.title.trim() || "task",
			prompt: spec.prompt,
			cwd: spec.cwd,
			agent: spec.agent,
			modelLabel: modelLabel(spec),
			status: "queued",
			createdAt: Date.now(),
			toolCalls: 0,
			turns: 0,
			usage: { input: 0, output: 0, cost: 0 },
			runs: 0,
			steers: [],
		};
		const entry = this.newEntry(task, { ...spec });
		this.entries.set(task.id, entry);
		this.record(entry, { kind: "prompt", text: spec.prompt, at: Date.now() });
		this.emit("created", task);
		this.emit("update", task);
		this.pump();
		return task;
	}

	/**
	 * Re-add tasks from an earlier session (see `toRecord`). Tasks that were queued or running are
	 * marked `interrupted`. `specFor` rebuilds the spec used when such a task is continued.
	 * Returns the restored tasks.
	 */
	restore(records: Task[], specFor: (task: Readonly<Task>) => TaskSpec): Task[] {
		const restored: Task[] = [];
		for (const record of records) {
			if (this.entries.has(record.id)) continue;
			const task: Task = { ...record, steers: [...record.steers], usage: { ...record.usage }, activity: undefined };
			if (task.worktree) task.worktree = { ...task.worktree };
			if (task.status === "queued" || task.status === "running") {
				task.status = "interrupted";
				task.endedAt ??= Date.now();
			}
			const entry = this.newEntry(task, { ...specFor(task), sessionFile: task.sessionFile });
			entry.transcriptLoaded = false;
			this.entries.set(task.id, entry);
			const n = Number(task.id.slice(1));
			if (Number.isFinite(n)) this.counter = Math.max(this.counter, n);
			restored.push(task);
		}
		return restored;
	}

	get(id: string): Task | undefined {
		return this.entries.get(normalizeId(id))?.task;
	}

	list(): Task[] {
		return [...this.entries.values()].map((e) => e.task);
	}

	active(): Task[] {
		return this.list().filter((t) => isActive(t.status));
	}

	/** Transcript of a task: prompts, steers, assistant messages, tool calls. */
	transcript(id: string): readonly TranscriptEntry[] {
		const entry = this.require(id);
		if (!entry.transcriptLoaded) {
			entry.transcriptLoaded = true;
			const loaded = this.options.loadTranscript?.(entry.task) ?? [];
			entry.transcript.unshift(...loaded);
		}
		return entry.transcript;
	}

	/** Add a line to a task's transcript, e.g. a scratchpad entry that reached it. Unknown ids are ignored. */
	annotate(id: string, item: { kind: "note" | "info"; text: string }): void {
		const entry = this.entries.get(normalizeId(id));
		if (entry) this.record(entry, { ...item, at: Date.now() });
	}

	/** Note the question a task asked. Any later message to the task counts as the answer. */
	ask(id: string, question: TaskQuestion): void {
		const entry = this.entries.get(normalizeId(id));
		if (!entry) return;
		entry.task.question = question;
		this.emit("update", entry.task);
	}

	/** Whether a finished task can still be continued. */
	canContinue(id: string): boolean {
		return this.continueRefusal(id) === undefined;
	}

	/**
	 * Why a message would not continue a finished task, as a fact (`its session was released and not
	 * saved`). Undefined when it would: the task is finished and its session is loaded or saved.
	 */
	continueRefusal(id: string): string | undefined {
		const entry = this.entries.get(normalizeId(id));
		if (!entry) return "the task is unknown";
		if (isActive(entry.task.status)) return "it is still running";
		if (!entry.handle && !entry.task.sessionFile) return "its session was released and not saved";
		return undefined;
	}

	/**
	 * Note that the main agent has the result of the task's last run, e.g. after `task_status` showed
	 * it. Hosts use the `read` event to drop a result they have not delivered yet. Ignored while the
	 * task runs and for unknown ids.
	 */
	markRead(id: string): void {
		const entry = this.entries.get(normalizeId(id));
		if (!entry || isActive(entry.task.status) || entry.task.readAt) return;
		entry.task.readAt = Date.now();
		this.emit("read", entry.task);
	}

	/**
	 * Send a message to a task. Running: injected into the current run. Queued: added to its prompt.
	 * Finished, cancelled or interrupted: the subagent continues with its full context.
	 */
	async steer(id: string, message: string, by: Actor = "user"): Promise<Task> {
		const entry = this.require(id);
		const { task } = entry;
		const text = message.trim();
		if (!text) throw new TaskError("Empty message", "empty_message");

		if (task.status === "queued") {
			if (entry.pending) entry.pending.text += `\n\nAdditional instruction: ${text}`;
			else {
				task.prompt += `\n\nAdditional instruction: ${text}`;
				entry.spec.prompt = task.prompt;
			}
			task.steers.push(text);
			this.record(entry, { kind: "steer", text, at: Date.now() });
		} else if (task.status === "running") {
			if (entry.starting) await entry.starting;
			// Failed or cancelled while its session was being created: handle it as what it is now.
			if (task.status !== "running") return this.steer(id, message, by);
			if (!entry.handle) throw new TaskError(`Task ${task.id} has no session`, "not_resumable");
			if ((await entry.handle.steer(text)) === false) {
				// The run is ending and takes no more messages. Wait for it, then continue the task.
				await this.settled(entry);
				return this.steer(id, message, by);
			}
			task.steers.push(text);
			this.record(entry, { kind: "steer", text, at: Date.now() });
		} else {
			const notResumable = () =>
				new TaskError(
					`Task ${task.id} cannot be continued (its session was released and not saved); start a new task instead`,
					"not_resumable",
				);
			if (!this.canContinue(task.id)) throw notResumable();
			// While this waits, release() leaves the session (and the worktree) alone.
			entry.continuing++;
			try {
				while (entry.finishing) await entry.finishing;
				if (entry.releasing) await entry.releasing;
			} finally {
				entry.continuing--;
			}
			// Another steer continued it in the meantime: join that run.
			if (isActive(task.status)) return this.steer(id, message, by);
			if (!this.canContinue(task.id)) throw notResumable();
			task.steers.push(text);
			this.record(entry, { kind: "continue", text, at: Date.now() });
			entry.pending = { text, kind: "continue" };
			task.status = "queued";
			task.error = undefined;
			task.cancelledBy = undefined;
			task.activity = "continuing…";
			this.pump();
		}
		// A message to a task that asked something is its answer.
		task.question = undefined;
		this.emit("update", task);
		this.emit("steered", task, text, by);
		return task;
	}

	/** Cancel a queued or running task. Finished tasks are returned unchanged. */
	async cancel(id: string, by: Actor = "user"): Promise<Task> {
		const entry = this.require(id);
		const { task } = entry;
		if (task.status === "queued") {
			task.cancelledBy = by;
			entry.pending = undefined;
			this.finish(entry, "cancelled", {});
			return task;
		}
		if (task.status !== "running") return task;
		task.cancelledBy = by;
		task.activity = "cancelling…";
		entry.cancelRequested = true;
		this.emit("update", task);
		if (entry.starting) await entry.starting.catch(() => {});
		try {
			await entry.handle?.abort();
		} finally {
			// abort() resolves once idle; normally `settled` has finished the task already.
			if (task.status === "running") this.finish(entry, "cancelled", {});
		}
		return task;
	}

	async cancelAll(by: Actor = "user"): Promise<Task[]> {
		const active = this.active();
		await Promise.allSettled(active.map((t) => this.cancel(t.id, by)));
		return active;
	}

	/** Wait until no task is queued or running and all finishing work is done. */
	async idle(): Promise<void> {
		while (this.active().length || [...this.entries.values()].some((e) => e.finishing)) {
			await Promise.all([...this.entries.values()].map((e) => e.finishing));
			if (this.active().length) await new Promise<void>((resolve) => this.once("finished", () => resolve()));
		}
	}

	/** Abort every run, dispose all sessions and forget all tasks. The manager stays usable. */
	async shutdown(): Promise<void> {
		this.closing = true;
		try {
			// Tasks that already ended finish their bookkeeping first (worktree commit, "finished"),
			// so their final state is reported and saved instead of being lost.
			while ([...this.entries.values()].some((e) => e.finishing)) {
				await Promise.allSettled([...this.entries.values()].map((e) => e.finishing));
			}
		} finally {
			this.closing = false;
		}
		const entries = [...this.entries.values()];
		this.entries.clear();
		this.counter = 0;
		await Promise.allSettled(
			entries.map(async (e) => {
				clearTimeout(e.timer);
				e.cancelRequested = true;
				if (e.starting) await e.starting.catch(() => {});
				if (e.task.status === "running") await e.handle?.abort().catch(() => {});
				await e.finishing?.catch(() => {});
				await this.releaseEntry(e);
			}),
		);
	}

	// --- internals -------------------------------------------------------------

	private newEntry(task: Task, spec: TaskSpec): Entry {
		return { task, spec, transcript: [], transcriptLoaded: true, runTurns: 0, wrapUpSent: false, continuing: 0 };
	}

	private require(id: string): Entry {
		const entry = this.entries.get(normalizeId(id));
		if (!entry) throw new TaskError(`Unknown task "${id}"`, "unknown_task");
		return entry;
	}

	/** Resolves when the task is no longer running. Rejects if that takes too long. */
	private settled(entry: Entry): Promise<void> {
		if (entry.task.status !== "running") return Promise.resolve();
		return new Promise<void>((resolve, reject) => {
			const done = (error?: Error) => {
				clearTimeout(timer);
				this.off("update", onUpdate);
				if (error) reject(error);
				else resolve();
			};
			const onUpdate = (task: Task) => {
				if (task === entry.task && task.status !== "running") done();
			};
			const timer = setTimeout(
				() => done(new TaskError(`Task ${entry.task.id} is finishing its run; send the message again`, "busy")),
				SETTLE_WAIT_MS,
			);
			timer.unref?.();
			this.on("update", onUpdate);
		});
	}

	private record(entry: Entry, item: TranscriptEntry): void {
		entry.transcript.push(item);
		if (entry.transcript.length > this.transcriptLimit) {
			entry.transcript.splice(0, entry.transcript.length - this.transcriptLimit);
		}
		this.emit("transcript", entry.task, item);
	}

	private runningCount(): number {
		let n = 0;
		for (const e of this.entries.values()) if (e.task.status === "running") n++;
		return n;
	}

	private pump(): void {
		if (this.closing) return;
		for (const entry of this.entries.values()) {
			if (this.runningCount() >= this.maxConcurrent) return;
			if (entry.task.status === "queued") this.launch(entry);
		}
	}

	private launch(entry: Entry): void {
		const { task } = entry;
		const pending = entry.pending;
		entry.pending = undefined;
		task.status = "running";
		task.startedAt = Date.now();
		task.endedAt = undefined;
		task.readAt = undefined;
		task.activity = pending ? "continuing…" : "starting…";
		entry.cancelRequested = false;
		this.emit("update", task);

		if (entry.handle) {
			this.beginRun(entry, pending?.text ?? task.prompt);
			return;
		}
		entry.starting = (async () => {
			try {
				// A release still under way (session dispose, worktree removal) finishes first.
				if (entry.releasing) await entry.releasing;
				const spec = { ...entry.spec, sessionFile: task.sessionFile ?? entry.spec.sessionFile };
				if (spec.isolation === "worktree" || task.worktree) {
					const workspace = this.options.workspace;
					if (!workspace) throw new TaskError("Worktree isolation is not available", "no_workspace");
					const { cwd, info } = await workspace.acquire(task, task.cwd, task.worktree);
					task.worktree = info;
					spec.cwd = cwd;
					this.record(entry, { kind: "info", text: `worktree ${info.path} (branch ${info.branch})`, at: Date.now() });
				}
				entry.handle = await this.options.createSession(task, spec, (event) => this.onEvent(entry, event));
				if (entry.handle.sessionFile) task.sessionFile = entry.handle.sessionFile;
			} catch (err) {
				entry.starting = undefined;
				this.finish(entry, "failed", { error: errorText(err) });
				return;
			}
			entry.starting = undefined;
			// Cancelled (or shut down) while the session was being created: cancel() finishes the task.
			if (task.status !== "running" || entry.cancelRequested) return;
			this.beginRun(entry, pending?.text ?? task.prompt);
		})();
	}

	private beginRun(entry: Entry, text: string): void {
		const { task, spec } = entry;
		task.runs++;
		entry.runTurns = 0;
		entry.wrapUpSent = false;
		entry.stopReason = undefined;
		task.wrappedUp = undefined;
		clearTimeout(entry.timer);
		if (spec.timeoutMs && spec.timeoutMs > 0) {
			entry.timer = setTimeout(() => {
				entry.stopReason = `timed out after ${Math.round(spec.timeoutMs! / 60_000)} min`;
				void entry.handle?.abort().catch(() => {});
			}, spec.timeoutMs);
			entry.timer.unref?.();
		}
		this.emit("started", task);
		const run = task.runs;
		entry.handle!.prompt(text).catch((err) => {
			// Only a failure of the current run counts (no API key, model error before the start...).
			if (task.status === "running" && task.runs === run) this.finish(entry, "failed", { error: errorText(err) });
		});
	}

	private onEvent(entry: Entry, event: SubagentEvent): void {
		const { task, spec } = entry;
		const at = Date.now();
		switch (event.type) {
			case "tool_start":
				task.toolCalls++;
				task.activity = `${event.name} ${event.summary}`.trim();
				this.record(entry, { kind: "tool", name: event.name, summary: event.summary, at });
				break;
			case "tool_end":
				this.record(entry, { kind: "tool_result", name: event.name, isError: event.isError, text: event.text, at });
				return;
			case "turn": {
				task.turns++;
				// An error or an abort is not work done: it does not use up the turn budget.
				if (!event.failed) entry.runTurns++;
				if (event.text) {
					task.activity = oneLine(event.text, 120);
					this.record(entry, { kind: "assistant", text: event.text, at });
				}
				if (event.usage) {
					const u = event.usage.usage;
					task.usage.input += (u.input ?? 0) + (u.cacheWrite ?? 0);
					task.usage.output += u.output ?? 0;
					if (u.cacheRead) task.usage.cacheRead = (task.usage.cacheRead ?? 0) + u.cacheRead;
					task.usage.cost += u.cost?.total ?? 0;
					this.emit("usage", task, event.usage);
				}
				// Hosts that do not report tool calls: treat every turn as one that continues.
				this.enforceTurnLimit(entry, spec, event.toolCalls !== 0);
				break;
			}
			case "retry":
				task.activity = event.text;
				this.record(entry, { kind: "info", text: event.text, at });
				break;
			case "error":
				this.record(entry, { kind: "error", text: event.text, at });
				return;
			case "settled":
				if (task.status !== "running") return;
				if (event.aborted && entry.stopReason) {
					this.finish(entry, "failed", { text: event.text, error: entry.stopReason });
				} else if (event.aborted) this.finish(entry, "cancelled", { text: event.text });
				else if (event.error) this.finish(entry, "failed", { text: event.text, error: event.error });
				else this.finish(entry, "done", { text: event.text });
				return;
		}
		this.emit("update", task);
	}

	private enforceTurnLimit(entry: Entry, spec: TaskSpec, continues: boolean): void {
		const max = spec.maxTurns ?? 0;
		if (max <= 0 || entry.task.status !== "running") return;
		// A turn without tool calls is the final answer: nothing to wrap up, and a message now would
		// start another turn.
		if (entry.runTurns >= max && !entry.wrapUpSent && continues) {
			entry.wrapUpSent = true;
			entry.task.wrappedUp = true;
			this.record(entry, { kind: "info", text: `turn limit (${max}) reached: asked to wrap up`, at: Date.now() });
			void entry.handle?.steer(WRAP_UP_MESSAGE).catch(() => {});
		} else if (entry.runTurns >= max + Math.max(0, spec.graceTurns ?? 3) && !entry.stopReason && continues) {
			entry.stopReason = `stopped after the turn limit of ${max} turns`;
			void entry.handle?.abort().catch(() => {});
		}
	}

	private finish(entry: Entry, status: TaskStatus, result: { text?: string; error?: string }): void {
		const { task } = entry;
		clearTimeout(entry.timer);
		entry.timer = undefined;
		task.status = status;
		task.endedAt = Date.now();
		task.activity = undefined;
		entry.cancelRequested = false;
		if (result.text !== undefined) task.resultText = result.text;
		if (result.error !== undefined) task.error = result.error;
		if (result.error) this.record(entry, { kind: "error", text: result.error, at: Date.now() });
		this.emit("update", task);

		const previous = entry.finishing ?? Promise.resolve();
		const finishing = previous
			.then(async () => {
				const workspace = this.options.workspace;
				if (task.worktree && !task.worktree.removed && workspace) {
					task.activity = "saving changes…";
					this.emit("update", task);
					try {
						task.worktree = await workspace.afterRun(task, task.worktree);
					} catch (err) {
						this.record(entry, { kind: "error", text: `worktree: ${errorText(err)}`, at: Date.now() });
					} finally {
						task.activity = undefined;
					}
				}
			})
			.finally(() => {
				if (entry.finishing === finishing) entry.finishing = undefined;
				// Dropped by shutdown() in the meantime.
				if (this.entries.get(task.id) !== entry) return;
				this.emit("update", task);
				this.emit("finished", task);
				void this.release();
			});
		entry.finishing = finishing;
		this.pump();
	}

	/** Dispose sessions of the tasks that finished longest ago, beyond `maxRetained`. */
	private async release(): Promise<void> {
		const finished = [...this.entries.values()]
			.filter((e) => e.handle && !isActive(e.task.status) && !e.finishing && !e.continuing)
			.sort((a, b) => (a.task.endedAt ?? 0) - (b.task.endedAt ?? 0));
		const excess = finished.slice(0, Math.max(0, finished.length - this.maxRetained));
		await Promise.allSettled(excess.map((e) => this.releaseEntry(e)));
	}

	private releaseEntry(entry: Entry): Promise<void> {
		entry.releasing ??= this.doRelease(entry).finally(() => {
			entry.releasing = undefined;
		});
		return entry.releasing;
	}

	private async doRelease(entry: Entry): Promise<void> {
		const handle = entry.handle;
		entry.handle = undefined;
		try {
			await handle?.dispose();
		} catch {
			// A failing extension shutdown must not block the rest.
		}
		const { task } = entry;
		const workspace = this.options.workspace;
		if (task.worktree && !task.worktree.removed && workspace) {
			try {
				task.worktree = await workspace.release(task.worktree);
			} catch {
				// Reported by the doctor as a stale worktree.
			}
		}
	}
}

export function isActive(status: TaskStatus): boolean {
	return status === "queued" || status === "running";
}

/** Serializable snapshot of a task, for persistence. */
export function toRecord(task: Readonly<Task>): Task {
	const { activity: _activity, ...rest } = task;
	return structuredClone(rest) as Task;
}

function modelLabel(spec: TaskSpec): string | undefined {
	if (!spec.model) return undefined;
	return `${spec.model.provider}/${spec.model.id}${spec.thinkingLevel ? `:${spec.thinkingLevel}` : ""}`;
}

function normalizeId(id: string): string {
	const s = id.trim().toLowerCase();
	return /^\d+$/.test(s) ? `t${s}` : s;
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function oneLine(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
