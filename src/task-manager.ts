/**
 * UI-free core: keeps track of background subagent tasks.
 *
 * The manager knows nothing about pi's TUI. It talks to subagents through the small
 * `SubagentHandle` interface, so tests can plug in a fake and SDK hosts can use it directly.
 */
import { EventEmitter } from "node:events";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export type TaskStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** What is needed to start a subagent. */
export interface TaskSpec {
	/** Short label shown in lists. */
	title: string;
	/** Full, self-contained instructions for the subagent. */
	prompt: string;
	/** Working directory of the subagent. */
	cwd: string;
	model?: Model<any>;
	thinkingLevel?: ThinkingLevel;
	/** Model/auth runtime to share with the main session. */
	modelRuntime?: ModelRuntime;
}

export interface TaskUsage {
	input: number;
	output: number;
	cost: number;
}

export interface Task {
	id: string;
	title: string;
	prompt: string;
	cwd: string;
	/** "provider/id" of the model, if known. */
	modelLabel?: string;
	status: TaskStatus;
	createdAt: number;
	startedAt?: number;
	endedAt?: number;
	/** One line describing what the subagent is doing right now. */
	activity?: string;
	toolCalls: number;
	turns: number;
	usage: TaskUsage;
	/** Final assistant text of the last run. */
	resultText?: string;
	error?: string;
	/** Who cancelled the task. "agent" = the main agent via task_cancel. */
	cancelledBy?: "agent" | "user";
	/** Number of prompts sent (1 + continuations). */
	runs: number;
	/** Steering messages sent while running. */
	steers: string[];
}

/** Events a subagent reports back to the manager. */
export type SubagentEvent =
	| { type: "tool"; name: string; summary: string }
	| { type: "text"; text: string }
	| { type: "turn"; usage?: Partial<TaskUsage> }
	| { type: "settled"; aborted: boolean; text?: string; error?: string };

/** Minimal control surface of one running subagent. */
export interface SubagentHandle {
	/** Start a run, or continue a finished one. Resolves/rejects independently of `settled`. */
	prompt(text: string): Promise<unknown>;
	/** Inject a message into the running run. */
	steer(text: string): Promise<unknown>;
	/** Abort the current run; resolves when idle. */
	abort(): Promise<void>;
	dispose(): void;
}

export type SessionFactory = (
	task: Readonly<Task>,
	spec: TaskSpec,
	emit: (event: SubagentEvent) => void,
) => Promise<SubagentHandle>;

export interface TaskManagerOptions {
	createSession: SessionFactory;
	/** Subagents that may run at the same time. Default 4. */
	maxConcurrent?: number;
	/** Finished tasks whose sessions stay alive for continuation. Default 20. */
	maxRetained?: number;
}

export interface TaskManagerEvents {
	/** Any change (status, activity, usage...). */
	update: [task: Task];
	/** A run ended (done, failed or cancelled). Fires again after each continuation. */
	finished: [task: Task];
	/** A steering message was accepted. `by` is "agent" for the task_steer tool. */
	steered: [task: Task, message: string, by: "agent" | "user"];
}

interface Entry {
	task: Task;
	spec: TaskSpec;
	handle?: SubagentHandle;
	/** Set while a session is being created. */
	starting?: Promise<void>;
}

export class TaskManager extends EventEmitter<TaskManagerEvents> {
	readonly maxConcurrent: number;
	readonly maxRetained: number;
	private readonly createSession: SessionFactory;
	private readonly entries = new Map<string, Entry>();
	private counter = 0;

	constructor(options: TaskManagerOptions) {
		super();
		this.createSession = options.createSession;
		this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 4);
		this.maxRetained = Math.max(0, options.maxRetained ?? 20);
	}

	/** Queue a task; it starts as soon as a slot is free. Returns immediately. */
	start(spec: TaskSpec): Task {
		const task: Task = {
			id: `t${++this.counter}`,
			title: spec.title.trim() || "task",
			prompt: spec.prompt,
			cwd: spec.cwd,
			modelLabel: spec.model
				? `${spec.model.provider}/${spec.model.id}${spec.thinkingLevel ? `:${spec.thinkingLevel}` : ""}`
				: undefined,
			status: "queued",
			createdAt: Date.now(),
			toolCalls: 0,
			turns: 0,
			usage: { input: 0, output: 0, cost: 0 },
			runs: 0,
			steers: [],
		};
		this.entries.set(task.id, { task, spec });
		this.emit("update", task);
		this.pump();
		return task;
	}

	get(id: string): Task | undefined {
		return this.entries.get(normalizeId(id))?.task;
	}

	list(): Task[] {
		return [...this.entries.values()].map((e) => e.task);
	}

	active(): Task[] {
		return this.list().filter((t) => t.status === "queued" || t.status === "running");
	}

	/**
	 * Steer a task. Running → the message is injected into the current run.
	 * Finished → the subagent continues with its full context. Queued → appended to the prompt.
	 */
	async steer(id: string, message: string, by: "agent" | "user" = "user"): Promise<Task> {
		const task = await this.applySteer(id, message);
		this.emit("steered", task, message.trim(), by);
		return task;
	}

	private async applySteer(id: string, message: string): Promise<Task> {
		const entry = this.require(id);
		const { task } = entry;
		const text = message.trim();
		if (!text) throw new Error("Empty message");

		if (task.status === "queued") {
			task.prompt += `\n\nAdditional instruction: ${text}`;
			entry.spec.prompt = task.prompt;
			task.steers.push(text);
			this.emit("update", task);
			return task;
		}
		if (task.status === "running") {
			if (entry.starting) await entry.starting;
			if (!entry.handle) throw new Error(`Task ${task.id} has no session`);
			task.steers.push(text);
			this.emit("update", task);
			await entry.handle.steer(text);
			return task;
		}
		// Finished: continue the conversation.
		if (!entry.handle) {
			throw new Error(`Task ${task.id} was released; start a new task instead`);
		}
		this.beginRun(entry, text);
		return task;
	}

	/** Cancel a queued or running task. */
	async cancel(id: string, by: "agent" | "user" = "user"): Promise<Task> {
		const entry = this.require(id);
		const { task } = entry;
		if (task.status === "queued") {
			task.cancelledBy = by;
			this.finish(entry, "cancelled", {});
			return task;
		}
		if (task.status !== "running") return task;
		task.cancelledBy = by;
		task.activity = "cancelling…";
		this.emit("update", task);
		if (entry.starting) await entry.starting.catch(() => {});
		try {
			await entry.handle?.abort();
		} finally {
			// abort() resolves once idle; normally `settled` already finished the task.
			if (task.status === "running") this.finish(entry, "cancelled", {});
		}
		return task;
	}

	async cancelAll(by: "agent" | "user" = "user"): Promise<Task[]> {
		const active = this.active();
		await Promise.allSettled(active.map((t) => this.cancel(t.id, by)));
		return active;
	}

	/** Abort and dispose every session and forget all tasks. The manager stays usable. */
	async shutdown(): Promise<void> {
		const entries = [...this.entries.values()];
		this.entries.clear();
		this.counter = 0;
		await Promise.allSettled(
			entries.map(async (e) => {
				if (e.starting) await e.starting.catch(() => {});
				if (e.task.status === "running") await e.handle?.abort().catch(() => {});
				e.handle?.dispose();
			}),
		);
	}

	// --- internals -------------------------------------------------------------

	private require(id: string): Entry {
		const entry = this.entries.get(normalizeId(id));
		if (!entry) throw new Error(`Unknown task "${id}"`);
		return entry;
	}

	private runningCount(): number {
		let n = 0;
		for (const e of this.entries.values()) if (e.task.status === "running") n++;
		return n;
	}

	private pump(): void {
		for (const entry of this.entries.values()) {
			if (this.runningCount() >= this.maxConcurrent) return;
			if (entry.task.status === "queued") this.launch(entry);
		}
	}

	private launch(entry: Entry): void {
		const { task } = entry;
		task.status = "running";
		task.startedAt = Date.now();
		task.activity = "starting…";
		this.emit("update", task);

		entry.starting = (async () => {
			try {
				entry.handle = await this.createSession(task, entry.spec, (event) => this.onEvent(entry, event));
			} catch (err) {
				this.finish(entry, "failed", { error: errorText(err) });
				return;
			} finally {
				entry.starting = undefined;
			}
			// Cancelled while the session was being created.
			if (task.status !== "running") return;
			this.beginRun(entry, task.prompt, false);
		})();
	}

	private beginRun(entry: Entry, text: string, resumed = true): void {
		const { task } = entry;
		if (resumed) {
			task.status = "running";
			task.startedAt = Date.now();
			task.endedAt = undefined;
			task.error = undefined;
			task.cancelledBy = undefined;
			task.activity = "continuing…";
			task.steers.push(text);
			this.emit("update", task);
		}
		task.runs++;
		const run = task.runs;
		entry.handle!.prompt(text).catch((err) => {
			// Only a failure of the current run counts (e.g. no API key, model error before start).
			if (task.status === "running" && task.runs === run) this.finish(entry, "failed", { error: errorText(err) });
		});
	}

	private onEvent(entry: Entry, event: SubagentEvent): void {
		const { task } = entry;
		switch (event.type) {
			case "tool":
				task.toolCalls++;
				task.activity = `${event.name} ${event.summary}`.trim();
				break;
			case "text":
				task.activity = event.text;
				break;
			case "turn":
				task.turns++;
				if (event.usage) {
					task.usage.input += event.usage.input ?? 0;
					task.usage.output += event.usage.output ?? 0;
					task.usage.cost += event.usage.cost ?? 0;
				}
				break;
			case "settled":
				if (task.status !== "running") return;
				if (event.aborted) this.finish(entry, "cancelled", { text: event.text });
				else if (event.error) this.finish(entry, "failed", { text: event.text, error: event.error });
				else this.finish(entry, "done", { text: event.text });
				return;
		}
		this.emit("update", task);
	}

	private finish(entry: Entry, status: TaskStatus, result: { text?: string; error?: string }): void {
		const { task } = entry;
		task.status = status;
		task.endedAt = Date.now();
		task.activity = undefined;
		if (result.text !== undefined) task.resultText = result.text;
		if (result.error !== undefined) task.error = result.error;
		this.emit("update", task);
		this.emit("finished", task);
		this.release();
		this.pump();
	}

	/** Dispose sessions of the oldest finished tasks beyond `maxRetained`. */
	private release(): void {
		const finished = [...this.entries.values()].filter((e) => e.handle && !isActive(e.task.status));
		const excess = finished.length - this.maxRetained;
		for (let i = 0; i < excess; i++) {
			const e = finished[i]!;
			e.handle!.dispose();
			e.handle = undefined;
		}
	}
}

export function isActive(status: TaskStatus): boolean {
	return status === "queued" || status === "running";
}

function normalizeId(id: string): string {
	const s = id.trim().toLowerCase();
	return /^\d+$/.test(s) ? `t${s}` : s;
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
