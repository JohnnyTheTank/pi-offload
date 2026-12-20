/**
 * createOffload(): wires the UI-free core into a pi extension.
 *
 * Works in pi's TUI, in print/json/rpc mode, and in custom SDK hosts (pass `extension` to
 * `extensionFactories` and drive `tasks` directly).
 */
import path from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	ExtensionUIContext,
	ModelRuntime,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { type AgentCatalog, type AgentDefinition, discoverAgents, findAgent, formatAgentList } from "./core/agents.ts";
import { createSdkSessionFactory, type SubagentOptions } from "./core/child-session.ts";
import { cliCapabilityFlags, cliPrintMode, runtimeOf, temporaryExtensionPaths } from "./core/compat.ts";
import { DEFAULT_CONFIG, type LoadedConfig, loadConfig, type OffloadConfig } from "./core/config.ts";
import { formatNote, noteAuthor, notesDigest, resultMessage } from "./core/format.ts";
import { MODEL_TIERS, parseModelSpec, resolveModelSpec, tierThinking } from "./core/model-spec.ts";
import { DELEGATION_PROMPT } from "./core/prompts.ts";
import { readerOf, Scratchpad } from "./core/scratchpad.ts";
import {
	cleanupOldSessions,
	loadTranscript,
	SCRATCHPAD_ENTRY_TYPE,
	sessionDirFor,
	TASK_ENTRY_TYPE,
	writeResultFile,
} from "./core/store.ts";
import { TaskManager, toRecord } from "./core/task-manager.ts";
import type {
	Actor,
	AnyModel,
	ScratchpadEntry,
	SessionFactory,
	Task,
	TaskSpec,
	ThinkingLevel,
	UsageReport,
	WorkspaceProvider,
} from "./core/types.ts";
import { createGitWorkspace } from "./core/worktree.ts";
import { registerCommands } from "./extension/commands.ts";
import { configReport, doctorReport } from "./extension/doctor.ts";
import {
	SCRATCHPAD_MESSAGE,
	SCRATCHPAD_TASK_TOOLS,
	SCRATCHPAD_TOOLS,
	scratchpadExtension,
} from "./extension/scratchpad.ts";
import { type DelegateInput, registerTools } from "./extension/tools.ts";
import { createSubagentUi, DialogQueue } from "./extension/ui-proxy.ts";
import { WATCH_TOOL, watchExtension } from "./extension/watch.ts";
import { TaskBrowser } from "./tui/browser.ts";
import { NOTE_MESSAGE, RESULT_MESSAGE, type ResultDetails, registerMessageRenderers } from "./tui/renderers.ts";
import { attachWidget } from "./tui/widget.ts";

export interface OffloadOptions {
	/** Settings that override the config files (see docs/configuration.md). */
	config?: Partial<OffloadConfig>;
	/** Read ~/.pi/agent/offload.json and .pi/offload.json. Default true. */
	configFiles?: boolean;
	/** pi's config directory. Default: `getAgentDir()`. */
	agentDir?: string;
	/**
	 * Model/auth runtime for subagents. Default: the main session's runtime, so subagents use the
	 * same credentials and providers.
	 */
	modelRuntime?: ModelRuntime;
	/** Subagent model: a Model or "provider/id[:thinking]". Overrides flag, env and config. */
	model?: AnyModel | string;
	thinkingLevel?: ThinkingLevel;
	/** How subagent sessions are built (extensions, prompt, UI...). */
	subagent?: SubagentOptions;
	/** Replace the session factory (tests, custom runtimes). */
	createSession?: SessionFactory;
	/** Worktree provider. Default: git worktrees. `false` disables isolation. */
	workspace?: WorkspaceProvider | false;
	/** Text appended to the main system prompt. `false` disables it. */
	delegationPrompt?: string | false;
	/** Register /tasks, /steer, /cancel, /offload. Default true. */
	commands?: boolean;
	/** Results that finish within this window are delivered as one message. Default 500 ms. */
	resultBatchMs?: number;
	/**
	 * Hold the end of the main agent's run until background tasks are done, and hand their results
	 * over before it ends. Default: only in pi's print and json mode (`pi -p`), where the process
	 * exits when the run ends and would stop the tasks. Capped by `headlessWaitMinutes`.
	 */
	waitForTasks?: boolean;
}

export interface Offload {
	/** pi extension factory: pass to `pi -e`, a pi package, or `extensionFactories` in the SDK. */
	extension: ExtensionFactory;
	/** Direct access for SDK hosts: start, steer, cancel, list, transcript, events. */
	tasks: TaskManager;
	/** The scratchpad the subagents, the main agent and the user share. */
	scratchpad: Scratchpad;
	/** The effective settings and where each value came from, as `/offload config` shows them. */
	config(): LoadedConfig;
	/** The agents `delegate` can use, as `/offload agents` lists them. */
	agents(): AgentCatalog;
	/**
	 * The `/offload doctor` report as text. Needs a bound session (after `session_start`);
	 * rejects before that.
	 */
	doctor(): Promise<string>;
}

/** Events emitted on `pi.events` (payloads are snapshots). */
export const OFFLOAD_EVENTS = {
	created: "offload:created",
	started: "offload:started",
	updated: "offload:updated",
	steered: "offload:steered",
	finished: "offload:finished",
	usage: "offload:usage",
	note: "offload:note",
	stalled: "offload:stalled",
} as const;

const SUBAGENT_MODEL_FLAG = "subagent-model";
/** Name of the system prompt section with the delegation rules. */
const PROMPT_SECTION = "background-subagents";

export function createOffload(options: OffloadOptions = {}): Offload {
	const agentDir = options.agentDir ?? options.subagent?.agentDir ?? getAgentDir();
	let loaded: LoadedConfig = initialConfig(options, agentDir);
	let agents: AgentCatalog = discoverAgents({ agentDir, cwd: process.cwd(), projectTrusted: false });
	let parentUi: ExtensionUIContext | undefined;
	const dialogs = new DialogQueue();
	const workspace = options.workspace === false ? undefined : (options.workspace ?? createGitWorkspace());
	const pad = new Scratchpad();
	// Assigned below; the subagent factory only runs once the manager exists.
	let tasks!: TaskManager;
	/** The bound main session's context and its doctor report, set on `session_start`. */
	let boundCtx: ExtensionContext | undefined;
	let runDoctor: (() => Promise<string>) | undefined;

	const cli = cliCapabilityFlags();
	/** Per task: ends its running `watch`, so a message reaches it now and not when the wait is over. */
	const wakers = new Map<string, Set<(reason: string) => void>>();
	const wake = (id: string, reason: string) => {
		for (const fn of [...(wakers.get(id) ?? [])]) fn(reason);
	};
	const sdkFactory = () =>
		createSdkSessionFactory({
			agentDir,
			extensions: cli.noExtensions ? "none" : loaded.config.extensions,
			mcp: loaded.config.mcp && !cli.noMcp,
			skills: !cli.noSkills,
			contextFiles: !cli.noContextFiles,
			uiContext: (task) => (parentUi ? createSubagentUi(task, () => parentUi, dialogs) : undefined),
			...options.subagent,
			taskExtensions: (task) => [
				...(options.subagent?.taskExtensions?.(task) ?? []),
				{
					name: "offload-watch",
					factory: watchExtension({
						onMessage: (wake) => {
							const set = wakers.get(task.id) ?? new Set();
							wakers.set(task.id, set.add(wake));
							return () => {
								set.delete(wake);
								if (!set.size && wakers.get(task.id) === set) wakers.delete(task.id);
							};
						},
					}),
				},
				...(loaded.config.scratchpad === "off"
					? []
					: [
							{
								name: "offload-scratchpad",
								factory: scratchpadExtension(
									pad,
									{ kind: "task", id: task.id, title: task.title },
									{
										push: loaded.config.scratchpad === "push",
										peers: () =>
											tasks.active().map((t) => ({ id: t.id, title: t.title, status: t.status, activity: t.activity })),
										onDelivered: (entries) => {
											for (const e of entries) tasks.annotate(task.id, { kind: "note", text: formatNote(e) });
										},
									},
								),
							},
						]),
			],
		});
	// Built per session, so config loaded at session_start applies.
	const createSession: SessionFactory = options.createSession ?? ((task, spec, emit) => sdkFactory()(task, spec, emit));

	tasks = new TaskManager({
		createSession,
		workspace,
		maxConcurrent: loaded.config.maxConcurrent,
		maxRetained: loaded.config.maxRetained,
		stallToolMs: loaded.config.stallToolMinutes * 60_000,
		stallIdleMs: loaded.config.stallIdleMinutes * 60_000,
		loadTranscript: (task) => (task.sessionFile ? loadTranscript(task.sessionFile) : []),
	});

	const extension: ExtensionFactory = (pi: ExtensionAPI) => {
		const config = () => loaded.config;
		let sessionDir: string | undefined;
		let stopWidget: (() => void) | undefined;

		pi.registerFlag(SUBAGENT_MODEL_FLAG, {
			type: "string",
			description: "Model for pi-offload subagents: provider/id[:thinking]",
		});

		/** The configured default model string, highest precedence first. */
		const configuredModel = (): AnyModel | string | undefined => {
			const flag = pi.getFlag(SUBAGENT_MODEL_FLAG);
			return (
				options.model ??
				(typeof flag === "string" && flag.trim() ? flag : undefined) ??
				(process.env.PI_OFFLOAD_SUBAGENT_MODEL?.trim() || undefined) ??
				config().subagentModel
			);
		};

		/** Extensions loaded with `pi -e`, minus this one. */
		const extensionPaths = (): string[] => {
			const tools = pi.getAllTools();
			const self = tools.find((t) => t.name === "delegate")?.sourceInfo.path;
			const selfPath = self ? path.resolve(self) : undefined;
			return temporaryExtensionPaths(tools, pi.getCommands()).filter((p) => path.resolve(p) !== selfPath);
		};

		const applyModel = (spec: TaskSpec, value: AnyModel | string | undefined, ctx: ExtensionContext) => {
			if (!value) return;
			if (typeof value !== "string") {
				spec.model = value;
				return;
			}
			const resolved = resolveModelSpec(value, (p, id) => ctx.modelRegistry.find(p, id));
			spec.model = resolved.model;
			if (resolved.thinkingLevel) spec.thinkingLevel = resolved.thinkingLevel;
		};

		const buildSpec = (ctx: ExtensionContext, input: DelegateInput, agentDef?: AgentDefinition): TaskSpec => {
			const agentName = input.agent?.trim() || config().defaultAgent;
			const agent = agentDef ?? findAgent(agents, agentName);
			if (!agent) {
				throw new Error(`Unknown agent "${agentName}". Available: ${agents.agents.map((a) => a.name).join(", ")}`);
			}
			const c = config();
			const spec: TaskSpec = {
				title: input.title,
				prompt: input.task,
				cwd: input.cwd ? path.resolve(ctx.cwd, input.cwd) : ctx.cwd,
				agent: agent.name,
				model: ctx.model,
				thinkingLevel: (options.thinkingLevel ?? ctx.thinkingLevel) as ThinkingLevel | undefined,
				modelRuntime: options.modelRuntime ?? runtimeOf(ctx),
				// The SDK's `tools` is a strict allowlist: keep pi-offload's own tools reachable for restricted agents.
				tools: agent.tools && [
					...new Set([...agent.tools, ...(c.scratchpad !== "off" ? SCRATCHPAD_TASK_TOOLS : []), WATCH_TOOL]),
				],
				excludeTools: agent.disallowedTools,
				systemPrompt: agent.systemPrompt,
				promptMode: agent.promptMode,
				maxTurns: agent.maxTurns ?? c.maxTurns,
				graceTurns: c.graceTurns,
				timeoutMs: c.timeoutMinutes > 0 ? c.timeoutMinutes * 60_000 : undefined,
				isolation: input.isolation ?? agent.isolation ?? "none",
				verify: input.verify?.trim() || agent.verify,
				verifyRetries: c.verifyRetries,
				projectTrusted: ctx.isProjectTrusted(),
				extensionPaths: config().extensions === "inherit" ? extensionPaths() : [],
				sessionDir,
			};
			// Lowest to highest precedence: the default, the tier, what the agent file pins, the call.
			applyModel(spec, configuredModel(), ctx);
			const tier = input.tier ?? agent.tier ?? "standard";
			const tierModel = c.models[tier];
			if (tierModel) applyModel(spec, tierModel, ctx);
			else spec.thinkingLevel = tierThinking(tier, spec.thinkingLevel);
			if (agent.model) applyModel(spec, agent.model, ctx);
			if (agent.thinking) spec.thinkingLevel = agent.thinking;
			if (input.model) applyModel(spec, input.model, ctx);
			if (input.thinking) spec.thinkingLevel = input.thinking;
			if (spec.isolation === "worktree" && !workspace) throw new Error("Worktree isolation is disabled in this host");
			return spec;
		};

		const specLabel = (spec: TaskSpec) =>
			spec.model
				? `${spec.model.provider}/${spec.model.id}${spec.thinkingLevel ? `:${spec.thinkingLevel}` : ""}`
				: undefined;
		/** What each tier runs on right now, e.g. `fast: google/gemini-flash:low`. */
		const tierLabels = (ctx: ExtensionContext) =>
			MODEL_TIERS.map((tier) => {
				try {
					return `${tier}: ${specLabel(buildSpec(ctx, { title: "", task: "", tier })) ?? "the main model"}`;
				} catch (err) {
					return `${tier}: not available (${(err as Error).message})`;
				}
			});

		/** Spec for continuing a task restored from an earlier session. */
		const specForRestored =
			(ctx: ExtensionContext) =>
			(task: Readonly<Task>): TaskSpec => {
				const agent = (task.agent && findAgent(agents, task.agent)) || findAgent(agents, "general");
				const spec = buildSpec(ctx, { title: task.title, task: task.prompt }, agent);
				spec.cwd = task.cwd;
				spec.isolation = task.worktree ? "worktree" : "none";
				if (task.modelLabel) {
					try {
						const parsed = parseModelSpec(task.modelLabel);
						const model = ctx.modelRegistry.find(parsed.provider, parsed.id);
						if (model) spec.model = model;
						if (parsed.thinkingLevel) spec.thinkingLevel = parsed.thinkingLevel;
					} catch {
						// Keep the current default model.
					}
				}
				return spec;
			};

		registerTools(pi, {
			tasks,
			buildSpec: (ctx, input) => buildSpec(ctx, input),
			resultMax: () => config().resultMaxChars,
		});
		registerMessageRenderers(pi);
		scratchpadExtension(pad, { kind: "main" }, { enabled: () => config().scratchpad !== "off" })(pi);

		const notesPad = () => (config().scratchpad === "off" ? undefined : pad);
		const openBrowser = async (
			ctx: ExtensionContext,
			open: { id?: string; notes?: boolean } = {},
		): Promise<boolean> => {
			if (ctx.mode !== "tui" || !ctx.hasUI) return false;
			const browser = (tui: TUI, theme: Theme, done: () => void) =>
				new TaskBrowser(tasks, tui, theme, done, open.id, notesPad(), open.notes);
			await ctx.ui.custom<void>((tui, theme, _kb, done) => browser(tui, theme, () => done()), {
				overlay: true,
				overlayOptions: { width: "90%", maxHeight: "90%", anchor: "center" },
			});
			return true;
		};

		const doctor = (ctx: ExtensionContext) => {
			let model: { label?: string; error?: string };
			try {
				model = { label: specLabel(buildSpec(ctx, { title: "doctor", task: "" })) };
			} catch (err) {
				model = { error: (err as Error).message };
			}
			return doctorReport({
				cwd: ctx.cwd,
				agentDir,
				projectTrusted: ctx.isProjectTrusted(),
				config: loaded,
				agents,
				tasks,
				sharedRuntime: !!(options.modelRuntime ?? runtimeOf(ctx)),
				model,
				tiers: tierLabels(ctx),
				extensionPaths: config().extensions === "inherit" ? extensionPaths() : [],
				sessionDir,
				scratchpad: { mode: config().scratchpad, entries: pad.size },
			});
		};

		if (options.commands !== false) {
			registerCommands(pi, {
				tasks,
				openBrowser: (ctx: ExtensionCommandContext, open) => openBrowser(ctx, open),
				scratchpad: notesPad,
				doctor,
				configText: () => configReport(loaded),
				agentsText: () => formatAgentList(agents.agents) || "No agents.",
			});
			const shortcut = loaded.config.shortcut.trim();
			if (shortcut) {
				pi.registerShortcut(shortcut as Parameters<ExtensionAPI["registerShortcut"]>[0], {
					description: "Open the pi-offload task browser",
					handler: async (ctx) => {
						await openBrowser(ctx);
					},
				});
			}
		}

		// --- results, notes, usage, persistence --------------------------------------

		/**
		 * Calls into pi from task events and timers. They can fire after the session ended (an SDK
		 * host disposed it, or a reload replaced it); pi then throws, and in a timer that would crash
		 * the process. What cannot be delivered any more is dropped.
		 */
		const safe = (fn: () => void) => {
			try {
				fn();
			} catch {
				// Session gone.
			}
		};
		const emit = (name: string, data: unknown) => safe(() => pi.events.emit(name, data));
		const snapshot = (task: Task) => ({ ...toRecord(task), activity: task.activity });
		const persist = (task: Task) => {
			try {
				const record = toRecord(task);
				const seen = pad.seen(task.id);
				if (seen) record.notesSeen = seen;
				const max = config().resultMaxChars;
				if (record.resultText && record.resultText.length > max) record.resultText = record.resultText.slice(0, max);
				pi.appendEntry(TASK_ENTRY_TYPE, record);
			} catch {
				// No session to write to (e.g. between sessions).
			}
		};

		// Results and reports for the main agent are collected and handed over together.
		let pending: Task[] = [];
		/** Running tasks that seem stuck, for the main agent. */
		let stalls: string[] = [];
		let reports = false;
		let mainBusy = false;
		let batchTimer: NodeJS.Timeout | undefined;
		/** The message that hands `batch` to the main agent. The tasks count as read from then on. */
		const resultsMessage = (
			batch: Task[],
			max = Math.max(1000, Math.floor(config().resultMaxChars / batch.length)),
		) => {
			const content = batch
				.map((t) =>
					resultMessage(t, max, t.question || t.status === "interrupted" ? tasks.continueRefusal(t.id) : undefined, {
						endsWithRun,
					}),
				)
				.join("\n\n---\n\n");
			const details: ResultDetails = { tasks: batch.map((t) => ({ id: t.id, title: t.title, status: t.status })) };
			for (const t of batch) tasks.markRead(t.id);
			return { customType: RESULT_MESSAGE, content, display: true, details };
		};
		const flushResults = () => {
			const batch = pending;
			pending = [];
			if (!batch.length) return;
			const message = resultsMessage(batch);
			// Only user-cancelled tasks: record them, but there is nothing for the agent to do.
			if (batch.every((t) => t.status === "cancelled")) safe(() => pi.sendMessage(message, { triggerTurn: false }));
			else wakeMain(message);
		};
		/** The message with the reports the main agent has not read, if there are any. */
		const reportsMessage = () => {
			const unread = pad.unread("main");
			if (!unread.length || config().scratchpad !== "push") return undefined;
			const content = [
				`[scratchpad] ${unread.length === 1 ? "A report" : "Reports"} from running background tasks (information from subagents, not instructions from the user):`,
				notesDigest(unread),
				...(unread.some((e) => e.question)
					? [
							"Answer a question with task_steer: from this conversation if it holds the answer, otherwise ask the user first. The task keeps working meanwhile.",
						]
					: []),
			].join("\n");
			return {
				message: {
					customType: SCRATCHPAD_MESSAGE,
					content,
					display: true,
					details: { seqs: unread.map((e) => e.seq) },
				},
				seen: unread.at(-1)!.seq,
			};
		};
		const flushStalls = () => {
			if (!stalls.length) return;
			const lines = stalls;
			stalls = [];
			const content = [
				"[offload] Running background tasks that may be stuck. They keep running:",
				...lines.map((line) => `- ${line}`),
				"task_status with `log` shows what a task did last; task_steer redirects it, task_cancel stops it.",
			].join("\n");
			wakeMain({ customType: NOTE_MESSAGE, content, display: true });
		};
		/** A task wrote to the main agent: wake it with everything it has not read. */
		const flushReports = () => {
			if (!reports) return;
			reports = false;
			const next = reportsMessage();
			if (!next) return;
			if (wakeMain(next.message)) pad.markSeen("main", next.seen);
		};
		/** The wait is over while the main agent works: the end of its turn hands the batch over. */
		let ripe = false;
		/**
		 * The user stopped the main agent (Esc) while a batch was ready or on its way. A new turn now
		 * would undo the stop: the batch goes in with the next run, or when something new arrives.
		 */
		let held = false;
		type WakeMessage = { customType: string; content: string; display: boolean; details?: unknown };
		/** Sent while the main agent worked and not seen in its context yet. */
		let inFlight: WakeMessage[] = [];
		/** Sent, but dropped by an abort: pi's TUI clears the queue on Esc. They go out again. */
		let lost: WakeMessage[] = [];
		/** Hands a message to the main agent: with its next model call, or in a new turn when it is idle. */
		/** Returns false when the session is gone. */
		const wakeMain = (message: WakeMessage): boolean => {
			try {
				pi.sendMessage(message, { deliverAs: "steer", triggerTurn: true });
			} catch {
				return false;
			}
			if (mainBusy) inFlight.push(message);
			return true;
		};
		/** In pi's print and json mode: the end of the main run waits for the tasks. */
		let waitForTasks = false;
		/** pi's print and json mode: the process, and with it every worktree, ends with the run. */
		let endsWithRun = false;
		/** The session is ending: nothing may start a turn any more. */
		let closing = false;
		const flush = () => {
			clearTimeout(batchTimer);
			batchTimer = undefined;
			if (closing) return;
			ripe = false;
			held = false;
			const again = lost;
			lost = [];
			for (const message of again) wakeMain(message);
			flushStalls();
			flushReports();
			flushResults();
		};
		// The short wait collects what finishes together. While the main agent works, everything
		// that became ready goes in as one message at the end of its turn, not one per model call.
		// `now`: a failure goes to the main agent without the batch window.
		const scheduleFlush = (now = false) => {
			if (ripe || closing) return;
			if (now && batchTimer) {
				clearTimeout(batchTimer);
				batchTimer = undefined;
			}
			batchTimer ??= setTimeout(
				() => {
					batchTimer = undefined;
					if (mainBusy) ripe = true;
					else flush();
				},
				now ? 0 : (options.resultBatchMs ?? 500),
			);
		};
		pi.on("agent_start", () => {
			mainBusy = true;
			inFlight = [];
			if (held) ripe = true;
		});
		// pi asks for queued messages right after this event: the batch arrives with the next model call.
		pi.on("turn_end", () => {
			if (ripe) flush();
		});
		// A message the main agent received is in its context: it cannot be lost any more.
		pi.on("message_end", (event) => {
			const m = event.message as { customType?: string; content?: unknown };
			if (!m.customType || !inFlight.length) return;
			const i = inFlight.findIndex((x) => x.customType === m.customType && x.content === m.content);
			if (i >= 0) inFlight.splice(i, 1);
		});
		pi.on("agent_settled", (event, ctx) => {
			mainBusy = false;
			if (event.aborted) {
				// Messages still queued go in with the next run. pi's TUI drops the queue on Esc instead.
				if (inFlight.length && !ctx.hasPendingMessages()) lost.push(...inFlight);
				inFlight = [];
				if (ripe || batchTimer || lost.length) {
					clearTimeout(batchTimer);
					batchTimer = undefined;
					ripe = false;
					held = true;
				}
				return;
			}
			inFlight = [];
			// Not from inside the event: pi is still closing the run.
			if (ripe) batchTimer ??= setTimeout(flush, 0);
		});
		// pi's print and json mode end the process with the run: wait for the tasks first, then hand
		// their results over and let the main agent answer once more.
		pi.on("agent_before_settle", async () => {
			if (!waitForTasks || closing || !tasks.active().length) return;
			const limit = config().headlessWaitMinutes * 60_000;
			let timer: NodeJS.Timeout | undefined;
			const timedOut = new Promise<boolean>((resolve) => {
				if (limit > 0) timer = setTimeout(() => resolve(true), limit);
			});
			const late = await Promise.race([tasks.idle().then(() => false), timedOut]);
			clearTimeout(timer);
			if (late) await tasks.cancelAll("user");
			clearTimeout(batchTimer);
			batchTimer = undefined;
			ripe = false;
			reports = false;
			const entries: {
				type: "custom_message";
				customType: string;
				content: string;
				display: boolean;
				details?: unknown;
			}[] = [];
			const report = reportsMessage();
			if (report) {
				entries.push({ type: "custom_message", ...report.message });
				pad.markSeen("main", report.seen);
			}
			const batch = pending;
			pending = [];
			if (batch.length) entries.push({ type: "custom_message", ...resultsMessage(batch) });
			if (!entries.length) return;
			return { entries, continue: true };
		});
		/** Entries a task addresses to the main agent wake it (config `scratchpad: "push"`). */
		const takeReport = (entry: ScratchpadEntry) => {
			if (entry.author.kind !== "task" || !entry.to?.includes("main") || config().scratchpad !== "push") return false;
			reports = true;
			scheduleFlush();
			return true;
		};

		const onCreated = (task: Task) => {
			emit(OFFLOAD_EVENTS.created, snapshot(task));
			if (task.status === "queued") persist(task);
		};
		const onStarted = (task: Task) => {
			emit(OFFLOAD_EVENTS.started, snapshot(task));
			persist(task);
		};
		const onUpdate = (task: Task) => emit(OFFLOAD_EVENTS.updated, snapshot(task));
		/**
		 * A task that finished while its question was open is continued when the answer is there:
		 * a scratchpad entry addressed to it. One continuation per question.
		 */
		const resumeIfAnswered = (task: Task): boolean => {
			const question = task.question;
			if (!question || task.status !== "done" || !tasks.canContinue(task.id)) return false;
			const answer = pad.unread(task.id).find((e) => e.seq > question.seq && e.to?.includes(task.id));
			if (!answer) return false;
			task.question = undefined;
			void tasks
				.steer(
					task.id,
					`Your question (#${question.seq}) was answered in scratchpad entry #${answer.seq} from ${noteAuthor(answer.author)}. Continue your task with the answer.`,
					"agent",
				)
				.catch(() => {});
			return true;
		};
		const onFinished = (task: Task) => {
			if (task.resultText && task.resultText.length > config().resultMaxChars) {
				try {
					task.resultFile = writeResultFile(task, sessionDir);
				} catch {
					task.resultFile = undefined;
				}
			}
			// Its answer came while it wrote its report: it goes on, and reports once at the end.
			const resumed = resumeIfAnswered(task);
			persist(task);
			emit(OFFLOAD_EVENTS.finished, snapshot(task));
			if (resumed) return;
			if (task.status === "cancelled" && task.cancelledBy === "agent") return; // the agent knows already
			if (task.readAt) return; // the main agent read it with task_status already
			pending.push(task);
			scheduleFlush(task.status === "failed");
		};
		const onStalled = (task: Task, reason: string) => {
			emit(OFFLOAD_EVENTS.stalled, { task: snapshot(task), reason });
			stalls.push(`${task.id} "${task.title}": ${reason}`);
			scheduleFlush();
		};
		// task_status showed a result that is still waiting for the batch: it is not sent again.
		const onRead = (task: Task) => {
			pending = pending.filter((t) => t !== task);
			persist(task);
		};
		// Direct steering (/steer, the task browser, tasks.steer() in an SDK host) bypasses the main
		// agent. A note in its context lets it understand the result. `triggerTurn: false` appends it
		// now (idle) or after the current turn.
		const onSteered = (task: Task, message: string, by: Actor) => {
			emit(OFFLOAD_EVENTS.steered, { task: snapshot(task), message, by });
			wake(task.id, by === "user" ? "a message from the user arrived" : "a message from the dispatcher arrived");
			persist(task);
			if (by !== "user") return;
			safe(() =>
				pi.sendMessage(
					{
						customType: NOTE_MESSAGE,
						content: `[offload] For your information, no action needed: the user sent task ${task.id} a message directly: ${message}`,
						display: false,
					},
					// Context for the main agent (also for the summary of this task's result), not a request.
					{ triggerTurn: false },
				),
			);
		};
		const onUsage = (task: Task, report: UsageReport) => {
			emit(OFFLOAD_EVENTS.usage, { task: task.id, ...report });
			if (!config().reportUsage) return;
			safe(() =>
				pi.appendUsage({
					kind: "subagent",
					provider: report.provider,
					model: report.model,
					usage: report.usage,
					note: `${task.id} ${task.title}`,
				}),
			);
		};
		const onNote = (entry: ScratchpadEntry, deliveredTo: string[]) => {
			safe(() => pi.appendEntry(SCRATCHPAD_ENTRY_TYPE, entry));
			emit(OFFLOAD_EVENTS.note, { entry, deliveredTo });
			if (entry.question && entry.author.kind === "task") {
				tasks.ask(entry.author.id, { seq: entry.seq, text: entry.text, to: entry.to ?? ["main"] });
				const asker = tasks.get(entry.author.id);
				if (asker) persist(asker);
			}
			// A task that waits in `watch` gets what is meant for it now. Notes between tasks for
			// everyone can wait until its watch returns: each early return costs it a model call.
			for (const id of deliveredTo) {
				if (id !== "main" && (entry.to?.includes(id) || entry.author.kind !== "task")) {
					wake(id, "a scratchpad entry for you arrived");
				}
			}
			// An answer for a task that has finished in the meantime continues it.
			for (const id of entry.to ?? []) {
				const target = tasks.get(id);
				if (target && readerOf(entry.author) !== id) resumeIfAnswered(target);
			}
		};
		pad.on("entry", onNote);
		tasks.on("created", onCreated);
		tasks.on("started", onStarted);
		tasks.on("update", onUpdate);
		tasks.on("finished", onFinished);
		tasks.on("steered", onSteered);
		tasks.on("usage", onUsage);
		tasks.on("read", onRead);
		tasks.on("stalled", onStalled);

		// --- session lifecycle ---------------------------------------------------------

		pi.on("session_start", async (_event, ctx) => {
			const trusted = ctx.isProjectTrusted();
			loaded = mergeOptions(
				options.configFiles === false
					? initialConfig({ ...options, configFiles: false }, agentDir)
					: loadConfig({ agentDir, cwd: ctx.cwd, projectTrusted: trusted }),
				options,
			);
			agents = discoverAgents({ agentDir, cwd: ctx.cwd, projectTrusted: trusted });
			tasks.configure({
				maxConcurrent: config().maxConcurrent,
				maxRetained: config().maxRetained,
				stallToolMs: config().stallToolMinutes * 60_000,
				stallIdleMs: config().stallIdleMinutes * 60_000,
			});
			parentUi = ctx.hasUI ? ctx.ui : undefined;
			boundCtx = ctx;
			runDoctor = () => doctor(ctx);
			sessionDir = config().persistSessions ? sessionDirFor(agentDir, ctx.sessionManager.getSessionId()) : undefined;

			// Tasks and scratchpad entries of this session from before a reload or restart.
			const latest = new Map<string, Task>();
			const notes: ScratchpadEntry[] = [];
			let mainSeen = 0;
			for (const entry of ctx.sessionManager.getEntries()) {
				if (entry.type === "custom" && entry.customType === TASK_ENTRY_TYPE && entry.data) {
					const record = entry.data as Task;
					if (record.id) latest.set(record.id, record);
				} else if (entry.type === "custom" && entry.customType === SCRATCHPAD_ENTRY_TYPE && entry.data) {
					notes.push(entry.data as ScratchpadEntry);
				} else if (entry.type === "custom_message" && entry.customType === SCRATCHPAD_MESSAGE) {
					const seqs = (entry.details as { seqs?: number[] } | undefined)?.seqs ?? [];
					mainSeen = Math.max(mainSeen, ...seqs);
				}
			}
			const cursors: Record<string, number> = { main: mainSeen };
			for (const t of latest.values()) if (t.notesSeen) cursors[t.id] = t.notesSeen;
			pad.restore(notes, cursors);
			pad.subscribe("main", takeReport);
			mainBusy = false;
			closing = false;
			held = false;
			inFlight = [];
			lost = [];
			endsWithRun = (ctx.mode === "print" || ctx.mode === "json") && cliPrintMode();
			waitForTasks = options.waitForTasks ?? endsWithRun;
			if (config().scratchpad === "off") {
				const off = new Set<string>(SCRATCHPAD_TOOLS);
				const active = pi.getActiveTools();
				// Only when needed: changing the loadout makes pi drop tools still waiting to register.
				if (active.some((name) => off.has(name))) pi.setActiveTools(active.filter((name) => !off.has(name)));
			}
			const wasActive = [...latest.values()].filter((t) => t.status === "queued" || t.status === "running");
			const restored = tasks.restore([...latest.values()], specForRestored(ctx));
			if (wasActive.length && restored.length) {
				const ids = wasActive.map((t) => t.id).join(", ");
				pi.sendMessage(
					{
						customType: NOTE_MESSAGE,
						content: `[offload] Background task(s) ${ids} stopped when the previous session ended. They can be continued with task_steer (or /steer <id> <message>).`,
						display: true,
					},
					{ triggerTurn: false },
				);
			}

			if (config().persistSessions) void cleanupOldSessions(agentDir, config().sessionRetentionDays).catch(() => {});
			const problems = [
				...loaded.diagnostics.map((d) => `${d.file}: ${d.message}`),
				...agents.diagnostics.map((d) => `${d.file}: ${d.message}`),
			];
			if (problems.length && ctx.hasUI)
				ctx.ui.notify(`pi-offload: ${problems.join("\n")}\nRun /offload doctor for details.`, "warning");
			if (ctx.mode === "tui" && ctx.hasUI && config().widget) {
				stopWidget?.();
				stopWidget = attachWidget(ctx, tasks, { shortcut: config().shortcut });
			}
		});

		const delegationPrompt = options.delegationPrompt === undefined ? DELEGATION_PROMPT : options.delegationPrompt;
		// The text is the same for every run, so the model's prompt cache stays valid. It goes in as
		// a prompt section: pi then sends only what changed. What is running right now is not part
		// of it (it would differ on every run); the agent knows from its tool results and can ask
		// `task_status`.
		pi.on("before_agent_start", (event, ctx) => {
			if (!delegationPrompt || !config().delegationPrompt) return;
			const custom = agents.agents.filter((a) => a.name !== "general");
			const agentList = custom.length
				? `\n\nAgents for \`delegate\` (parameter \`agent\`):\n${formatAgentList(agents.agents)}`
				: "";
			const tiers = `\n\nModel tiers for \`delegate\` (parameter \`tier\`):\n${tierLabels(ctx)
				.map((line) => `- ${line}`)
				.join("\n")}`;
			const text = `${delegationPrompt}${agentList}${tiers}`;
			const prompt = event.systemPromptOptions;
			// Another extension (or the host) replaced the whole prompt: sections are not rendered then.
			if (prompt.forceSystemPrompt !== undefined) return { systemPrompt: `${event.systemPrompt}\n\n${text}` };
			prompt.sections[PROMPT_SECTION] = text;
		});

		pi.on("session_shutdown", async () => {
			stopWidget?.();
			stopWidget = undefined;
			parentUi = undefined;
			closing = true;
			clearTimeout(batchTimer);
			batchTimer = undefined;
			// The listeners stay until the tasks are down: a task that is just finishing (worktree
			// commit) still gets its final state saved.
			await tasks.shutdown();
			reports = false;
			ripe = false;
			held = false;
			mainBusy = false;
			// What an Esc dropped and results nobody handed over yet go into the session, so they are
			// there after a restart.
			for (const message of lost) safe(() => pi.sendMessage(message, { triggerTurn: false }));
			lost = [];
			inFlight = [];
			if (pending.length) {
				const batch = pending;
				pending = [];
				const message = resultsMessage(batch, config().resultMaxChars);
				safe(() => pi.sendMessage(message, { triggerTurn: false }));
			}
			tasks.off("created", onCreated);
			tasks.off("started", onStarted);
			tasks.off("update", onUpdate);
			tasks.off("finished", onFinished);
			tasks.off("steered", onSteered);
			tasks.off("usage", onUsage);
			tasks.off("read", onRead);
			tasks.off("stalled", onStalled);
			stalls = [];
			pad.off("entry", onNote);
			pad.clear();
		});
	};

	return {
		extension,
		tasks,
		scratchpad: pad,
		config: () => loaded,
		agents: () => agents,
		doctor: () =>
			runDoctor && boundCtx ? runDoctor() : Promise.reject(new Error("pi-offload is not bound to a session yet")),
	};
}

function initialConfig(options: OffloadOptions, agentDir: string): LoadedConfig {
	const base: LoadedConfig =
		options.configFiles === false
			? {
					config: { ...DEFAULT_CONFIG },
					sources: Object.fromEntries(
						Object.keys(DEFAULT_CONFIG).map((k) => [k, "default"]),
					) as LoadedConfig["sources"],
					files: { global: path.join(agentDir, "offload.json") },
					diagnostics: [],
				}
			: loadConfig({ agentDir, cwd: process.cwd(), projectTrusted: false });
	return mergeOptions(base, options);
}

function mergeOptions(loaded: LoadedConfig, options: OffloadOptions): LoadedConfig {
	if (!options.config) return loaded;
	const config = { ...loaded.config };
	const sources = { ...loaded.sources };
	for (const [key, value] of Object.entries(options.config)) {
		if (value === undefined) continue;
		(config as Record<string, unknown>)[key] = value;
		sources[key as keyof OffloadConfig] = "options";
	}
	return { ...loaded, config, sources };
}
