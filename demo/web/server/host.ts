/**
 * The pi side of the web demo: one main agent session with pi-offload, as in demo/sdk-host.ts,
 * plus a fan-out of its events to the connected browsers.
 *
 * Models (provider/id[:thinking]), as in the other demos:
 *   PI_OFFLOAD_MODEL           main agent (default google/gemini-flash-latest:low)
 *   PI_OFFLOAD_SUBAGENT_MODEL  subagents (default: same as the main agent)
 *   PI_OFFLOAD_CWD             working directory (default demo/playground)
 *   PI_OFFLOAD_DEMO_FAUX=1     scripted models instead (server/faux.ts): no key, no cost
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
	createOffload,
	type Offload,
	resolveModelSpec,
	type ScratchpadEntry,
	type Task,
	type TranscriptEntry,
} from "../../../src/index.ts";
import { registerMockModels } from "./faux.ts";
import { ChatLog } from "./messages.ts";
import type {
	ChatMessage,
	NoteWritten,
	ServerEvent,
	ServerInfo,
	Snapshot,
	TaskView,
	ScratchpadEntry as WireScratchpadEntry,
	TranscriptEntry as WireTranscriptEntry,
} from "./protocol.ts";

/** How long message and task updates are collected before they go out. */
const FLUSH_MS = 40;

export interface Host {
	info: ServerInfo;
	snapshot(): Snapshot;
	subscribe(listener: (event: ServerEvent) => void): () => void;
	prompt(text: string): void;
	abort(): Promise<void>;
	transcript(taskId: string): WireTranscriptEntry[];
	steer(taskId: string, text: string): Promise<TaskView>;
	cancel(taskId: string): Promise<TaskView>;
	/** Posts a note as the user to the scratchpad; running tasks get it before their next step. */
	writeNote(text: string, topic?: string): NoteWritten;
	shutdown(): Promise<void>;
}

export async function createHost(repoRoot: string): Promise<Host> {
	const envFile = path.join(repoRoot, ".env");
	if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

	const cwd = path.resolve(process.env.PI_OFFLOAD_CWD ?? path.join(repoRoot, "demo", "playground"));
	const mock = process.env.PI_OFFLOAD_DEMO_FAUX === "1";
	const setup = mock ? await mockSetup() : await realSetup();
	const { runtime, agentDir, offload } = setup;

	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		// Only pi-offload, so the demo behaves the same on every machine.
		noExtensions: true,
		...(mock && { noSkills: true, noContextFiles: true }),
		extensionFactories: [offload.extension],
	});
	await loader.reload();

	const { session } = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime: runtime,
		model: setup.model,
		thinkingLevel: setup.thinkingLevel,
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(cwd),
	});
	// Fires session_start: pi-offload loads its config files and agent definitions.
	await session.bindExtensions({});

	const info: ServerInfo = {
		model: setup.modelLabel,
		subagentModel: setup.subagentLabel ?? `same as main (${setup.modelLabel})`,
		cwd: path.relative(repoRoot, cwd) || ".",
		mock,
	};

	// --- fan-out -------------------------------------------------------------------
	const listeners = new Set<(event: ServerEvent) => void>();
	const send = (event: ServerEvent) => {
		for (const listener of listeners) listener(event);
	};
	// Streaming text changes a message many times a second; send the latest state in batches.
	const dirtyMessages = new Map<string, ChatMessage>();
	const dirtyTasks = new Set<string>();
	let timer: NodeJS.Timeout | undefined;
	const flush = () => {
		clearTimeout(timer);
		timer = undefined;
		for (const message of dirtyMessages.values()) send({ type: "message", data: structuredClone(message) });
		dirtyMessages.clear();
		for (const id of dirtyTasks) {
			const task = offload.tasks.get(id);
			if (task) send({ type: "task", data: toView(task) });
		}
		dirtyTasks.clear();
	};
	const schedule = () => {
		timer ??= setTimeout(flush, FLUSH_MS);
	};

	const chat = new ChatLog({
		onMessage: (message) => {
			dirtyMessages.set(message.id, message);
			schedule();
		},
		onRunning: (running) => {
			flush();
			send({ type: "running", data: { running } });
		},
	});
	session.subscribe((event) => chat.apply(event));

	const taskChanged = (task: Task) => {
		dirtyTasks.add(task.id);
		schedule();
	};
	for (const name of ["created", "started", "update", "finished"] as const) offload.tasks.on(name, taskChanged);
	// Tasks that wait in `watch`, and for what. A wait ends with the tool's result or the run.
	const waiting = new Map<string, string>();
	const toView = (task: Readonly<Task>) => viewOf(offload, task, waiting.get(task.id));
	offload.tasks.on("finished", (task: Task) => waiting.delete(task.id));
	offload.tasks.on("transcript", (task: Task, entry: TranscriptEntry) => {
		const before = waiting.get(task.id);
		const after = waitingAfter(before, entry);
		if (after !== before) {
			if (after) waiting.set(task.id, after);
			else waiting.delete(task.id);
			dirtyTasks.add(task.id);
		}
		flush();
		send({ type: "transcript", data: { taskId: task.id, entry: wire(entry) } });
	});

	// Scratchpad entries from tasks, the main agent and the user, with the running tasks that got them.
	const onNote = (entry: ScratchpadEntry, deliveredTo: string[]) => {
		flush();
		send({ type: "note", data: { entry: wireNote(entry), deliveredTo } });
	};
	offload.scratchpad.on("entry", onNote);

	const taskOrThrow = (id: string) => {
		const task = offload.tasks.get(id);
		if (!task) throw new HttpError(404, `Unknown task "${id}"`);
		return task;
	};

	return {
		info,
		snapshot: () => ({
			info,
			messages: structuredClone(chat.messages),
			running: chat.running,
			tasks: offload.tasks.list().map((t) => toView(t)),
			notes: offload.scratchpad.read().map(wireNote),
		}),
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		prompt(text) {
			// While the main agent works, the message steers its current run. Not awaited:
			// prompt() resolves only when the run is over.
			void session
				.prompt(text, session.isStreaming ? { streamingBehavior: "steer" } : undefined)
				.catch((err: unknown) => console.error(`main agent: ${(err as Error).message}`));
		},
		abort: () => session.abort(),
		transcript: (id) => offload.tasks.transcript(taskOrThrow(id).id).map(wire),
		async steer(id, text) {
			const task = await offload.tasks.steer(taskOrThrow(id).id, text, "user");
			return toView(task);
		},
		async cancel(id) {
			const task = await offload.tasks.cancel(taskOrThrow(id).id, "user");
			return toView(task);
		},
		writeNote(text, topic) {
			const { entry, deliveredTo } = offload.scratchpad.write({ kind: "user" }, { text, topic });
			return { seq: entry.seq, deliveredTo };
		},
		async shutdown() {
			clearTimeout(timer);
			offload.scratchpad.off("entry", onNote);
			await offload.tasks.shutdown();
			session.dispose();
			setup.cleanup?.();
		},
	};
}

export class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

// --- models ------------------------------------------------------------------------

interface Setup {
	runtime: ModelRuntime;
	agentDir: string;
	offload: Offload;
	model: NonNullable<ReturnType<ModelRuntime["getModel"]>>;
	thinkingLevel: NonNullable<Parameters<typeof createAgentSession>[0]>["thinkingLevel"];
	modelLabel: string;
	subagentLabel?: string;
	cleanup?: () => void;
}

/** Real models, like demo/sdk-host.ts: credentials from .env or pi's auth file. */
async function realSetup(): Promise<Setup> {
	const runtime = await ModelRuntime.create();
	const modelSpec = process.env.PI_OFFLOAD_MODEL ?? "google/gemini-flash-latest:low";
	const subagentSpec = process.env.PI_OFFLOAD_SUBAGENT_MODEL;
	const find = (p: string, id: string) => runtime.getModel(p, id);
	let main: ReturnType<typeof resolveModelSpec>;
	let sub: ReturnType<typeof resolveModelSpec> | undefined;
	try {
		main = resolveModelSpec(modelSpec, find);
		sub = subagentSpec ? resolveModelSpec(subagentSpec, find) : undefined;
	} catch (err) {
		throw new Error(`${(err as Error).message} Check PI_OFFLOAD_MODEL / PI_OFFLOAD_SUBAGENT_MODEL.`);
	}
	for (const m of [main.model, sub?.model]) {
		if (m && !runtime.hasConfiguredAuth(m.provider)) {
			throw new Error(
				`No credentials for "${m.provider}". Put the key into .env (see .env.example), run pi auth login ${m.provider}, or start the mock: npm run demo:web:mock`,
			);
		}
	}
	const thinkingLevel = main.thinkingLevel ?? "low";
	return {
		runtime,
		agentDir: getAgentDir(),
		// Subagent model: an explicit option here; createOffload would also read PI_OFFLOAD_SUBAGENT_MODEL.
		offload: createOffload({ config: { maxConcurrent: 3 }, model: subagentSpec }),
		model: main.model,
		thinkingLevel,
		modelLabel: `${main.model.provider}/${main.model.id}:${thinkingLevel}`,
		subagentLabel: sub ? `${sub.model.provider}/${sub.model.id}:${sub.thinkingLevel ?? thinkingLevel}` : undefined,
	};
}

/**
 * Scripted models. Everything pi would read or write goes to a temporary directory, so the
 * mock neither needs nor touches your pi setup.
 */
async function mockSetup(): Promise<Setup> {
	const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-offload-web-demo-"));
	const runtime = await ModelRuntime.create({
		authPath: path.join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const models = registerMockModels(runtime);
	return {
		runtime,
		agentDir,
		offload: createOffload({
			agentDir,
			configFiles: false,
			config: { maxConcurrent: 3 },
			model: models.worker,
			subagent: { agentDir, extensions: "none", mcp: false, contextFiles: false, skills: false },
		}),
		model: models.main,
		thinkingLevel: "off",
		modelLabel: `${models.main.provider}/${models.main.id} (mock)`,
		subagentLabel: `${models.worker} (mock)`,
		cleanup: () => fs.rmSync(agentDir, { recursive: true, force: true }),
	};
}

// --- conversions -------------------------------------------------------------------

/** What a task waits for after this transcript entry: a `watch` call starts a wait, its result ends it. */
export function waitingAfter(current: string | undefined, entry: TranscriptEntry): string | undefined {
	if (entry.kind === "tool") return entry.name === "watch" ? entry.summary || "a change" : undefined;
	if (entry.kind === "tool_result" && entry.name === "watch") return undefined;
	return current;
}

function viewOf(offload: Offload, task: Readonly<Task>, waiting: string | undefined): TaskView {
	const wt = task.worktree;
	return {
		id: task.id,
		title: task.title,
		prompt: task.prompt,
		agent: task.agent,
		modelLabel: task.modelLabel,
		status: task.status,
		createdAt: task.createdAt,
		startedAt: task.startedAt,
		endedAt: task.endedAt,
		activity: task.activity,
		toolCalls: task.toolCalls,
		turns: task.turns,
		usage: { ...task.usage },
		resultText: task.resultText,
		error: task.error,
		runs: task.runs,
		worktree: wt && {
			branch: wt.branch,
			path: wt.path,
			commits: wt.commits,
			diffstat: wt.diffstat,
			removed: wt.removed,
		},
		canContinue: offload.tasks.canContinue(task.id),
		waiting: task.status === "running" ? waiting : undefined,
	};
}

/** pi-offload's scratchpad entry; fails to compile if protocol.ts drifts. */
function wireNote(entry: ScratchpadEntry): WireScratchpadEntry {
	return structuredClone(entry);
}

/** pi-offload's transcript entry; the assignment fails to compile if protocol.ts drifts. */
function wire(entry: TranscriptEntry): WireTranscriptEntry {
	return entry;
}
