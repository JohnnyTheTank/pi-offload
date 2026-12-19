/**
 * Subagents as in-process pi SDK sessions (`createAgentSession`): no subprocess, no RPC.
 *
 * By default a subagent gets what the main agent has: the same settings, installed packages and
 * extensions, the CLI's built-in extensions (MCP, codemode, tool search), skills and context files.
 * Only pi-offload itself is left out, so subagents cannot delegate again.
 */
import { createHash } from "node:crypto";
import {
	type AgentSession,
	type AgentSessionEvent,
	createAgentSession,
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	DefaultResourceLoader,
	type Extension,
	type ExtensionUIContext,
	getAgentDir,
	type InlineExtension,
	type LoadExtensionsResult,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { SUBAGENT_PROMPT, worktreePrompt } from "./prompts.ts";
import type { SessionFactory, SubagentEvent, SubagentHandle, Task, TaskSpec, ThinkingLevel } from "./types.ts";

export interface SubagentOptions {
	/** pi's config directory. Default: `getAgentDir()` (`~/.pi/agent` or `PI_CODING_AGENT_DIR`). */
	agentDir?: string;
	/**
	 * `inherit` (default): the same extension discovery as the pi CLI (settings, packages, extension
	 * directories) plus the built-in MCP, codemode and tool search extensions.
	 * `none`: no extensions, only pi's built-in tools (and `extensionFactories`).
	 */
	extensions?: "inherit" | "none";
	/** Inline extensions for every subagent, e.g. the ones an SDK host gives its main session. */
	extensionFactories?: InlineExtension[];
	/** Inline extensions built for one task, e.g. pi-offload's scratchpad. Loaded also with `extensions: "none"`. */
	taskExtensions?: (task: Readonly<Task>) => InlineExtension[];
	/** Connect MCP servers in subagents. Default true. */
	mcp?: boolean;
	/** Load AGENTS.md / CLAUDE.md context files. Default true. */
	contextFiles?: boolean;
	/** Load skills. Default true. */
	skills?: boolean;
	/** Thinking level when neither the task nor the main session sets one. */
	thinkingLevel?: ThinkingLevel;
	/** Replaces the built-in subagent prompt. */
	systemPrompt?: string;
	/** Extra text appended to every subagent system prompt. */
	appendSystemPrompt?: string[];
	/**
	 * UI for dialogs that subagent extensions open (permission prompts, MCP sign-in...).
	 * Undefined: no UI, dialogs resolve as in pi's print mode (confirm → false).
	 */
	uiContext?: (task: Readonly<Task>) => ExtensionUIContext | undefined;
	/** Identifies the offload extension so it is not loaded into subagents. */
	isSelf?: (extension: Extension) => boolean;
	/** Every raw session event, e.g. for logging. */
	onSessionEvent?: (taskId: string, event: AgentSessionEvent) => void;
}

/** Tools only pi-offload registers. An extension with these is not loaded into subagents. */
export const OFFLOAD_TOOLS = ["delegate", "task_status", "task_steer", "task_cancel"] as const;

export function isOffloadExtension(extension: Extension): boolean {
	return extension.tools.has("delegate") && extension.tools.has("task_status");
}

/** The built-in extensions the pi CLI loads and SDK sessions do not. */
export function cliBuiltinExtensions(): InlineExtension[] {
	return [
		{ name: "codemode", factory: createCodemodeExtension(), replaceable: true, builtin: true } as InlineExtension,
		{ name: "tool-search", factory: createToolSearchExtension(), replaceable: true, builtin: true } as InlineExtension,
		{ name: "mcp", factory: createMcpExtension(), replaceable: true, builtin: true } as InlineExtension,
	];
}

/** Builds the system prompt parts appended for one task. */
export function subagentPromptParts(spec: TaskSpec, options: SubagentOptions, branch?: string): string[] {
	const base = options.systemPrompt ?? SUBAGENT_PROMPT;
	const agentPrompt = spec.systemPrompt?.trim();
	const parts = spec.promptMode === "replace" && agentPrompt ? [agentPrompt] : [base, agentPrompt ?? ""];
	if (branch) parts.push(worktreePrompt(branch));
	parts.push(...(options.appendSystemPrompt ?? []));
	return parts.filter((p) => p.trim());
}

/** Builds the session factory the TaskManager uses. */
export function createSdkSessionFactory(options: SubagentOptions = {}): SessionFactory {
	return async (task, spec, emit) => {
		const agentDir = options.agentDir ?? getAgentDir();
		const inherit = (options.extensions ?? "inherit") === "inherit";
		const isSelf = options.isSelf ?? isOffloadExtension;
		const settingsManager = SettingsManager.create(spec.cwd, agentDir, { projectTrusted: spec.projectTrusted ?? true });

		const loader = new DefaultResourceLoader({
			cwd: spec.cwd,
			agentDir,
			settingsManager,
			noExtensions: !inherit,
			extensionFactories: [
				...(inherit ? cliBuiltinExtensions() : []),
				...(options.extensionFactories ?? []),
				...(options.taskExtensions?.(task) ?? []),
			],
			additionalExtensionPaths: inherit ? (spec.extensionPaths ?? []) : [],
			disabledBuiltinExtensions: options.mcp === false ? ["mcp"] : [],
			extensionsOverride: (base: LoadExtensionsResult) => ({
				...base,
				extensions: base.extensions.filter((ext) => !isSelf(ext)),
			}),
			noContextFiles: options.contextFiles === false,
			noSkills: options.skills === false,
			noPromptTemplates: true,
			noThemes: true,
			packageCommandOutput: "capture",
			appendSystemPrompt: subagentPromptParts(spec, options, task.worktree?.branch),
		});
		await loader.reload();

		const sessionManager = spec.sessionFile
			? SessionManager.open(spec.sessionFile, spec.sessionDir, spec.cwd)
			: spec.sessionDir
				? SessionManager.create(spec.cwd, spec.sessionDir)
				: SessionManager.inMemory(spec.cwd);

		const { session } = await createAgentSession({
			cwd: spec.cwd,
			agentDir,
			modelRuntime: spec.modelRuntime,
			model: spec.model,
			thinkingLevel: spec.thinkingLevel ?? options.thinkingLevel,
			tools: spec.tools,
			excludeTools: spec.excludeTools,
			resourceLoader: loader,
			settingsManager,
			sessionManager,
			sessionStartEvent: { type: "session_start", reason: spec.sessionFile ? "resume" : "startup" },
		});

		const handle = wrapSession(session, task.id, emit, options.onSessionEvent);
		const uiContext = options.uiContext?.(task);
		try {
			// Fires session_start: MCP servers connect, extensions initialize.
			await session.bindExtensions({
				uiContext,
				mode: uiContext ? "rpc" : "print",
				onError: (error) => emit({ type: "error", text: `${error.extensionPath}: ${error.error}` }),
			});
		} catch (err) {
			await handle.dispose();
			throw err;
		}
		return handle;
	};
}

type AssistantLike = {
	role?: string;
	content?: unknown;
	provider?: string;
	model?: string;
	usage?: import("@earendil-works/pi-ai").Usage;
	stopReason?: string;
	errorMessage?: string;
};

/** Maps pi session events to the manager's small event set. Exported for tests. */
export function wrapSession(
	session: AgentSession,
	taskId: string,
	emit: (event: SubagentEvent) => void,
	onSessionEvent?: SubagentOptions["onSessionEvent"],
): SubagentHandle {
	let lastError: string | undefined;
	let disposed = false;
	/** Set from prompt() until pi has started the run (or queued or refused the prompt). */
	let launching: Promise<void> | undefined;
	let launched: (() => void) | undefined;
	const endLaunch = () => {
		launching = undefined;
		launched?.();
		launched = undefined;
	};

	// Everything queued for a subagent (a steer, scratchpad entries, the wrap-up request) reaches it
	// with its next model call. pi's default hands over one message per call. Set on the agent, not
	// with setSteeringMode(), which would save it to the user's settings.
	session.agent.steeringMode = "all";
	/** Tool call id → key of tool and arguments. */
	const callKeys = new Map<string, string>();

	const unsubscribe = session.subscribe((event) => {
		onSessionEvent?.(taskId, event);
		switch (event.type) {
			case "agent_start":
				lastError = undefined;
				endLaunch();
				break;
			case "tool_execution_start": {
				const key = callKey(event.toolName, event.args);
				callKeys.set(event.toolCallId, key);
				emit({ type: "tool_start", name: event.toolName, summary: summarizeArgs(event.args, event.toolName), key });
				break;
			}
			case "tool_execution_end":
				emit({
					type: "tool_end",
					name: event.toolName,
					key: callKeys.get(event.toolCallId),
					isError: event.isError,
					text: textOf((event.result as { content?: unknown } | undefined)?.content).slice(0, 4000),
				});
				callKeys.delete(event.toolCallId);
				break;
			case "message_end": {
				const msg = event.message as AssistantLike;
				if (msg.role !== "assistant") break;
				lastError = msg.stopReason === "error" ? (msg.errorMessage ?? "model error") : undefined;
				emit({
					type: "turn",
					text: textOf(msg.content),
					toolCalls: Array.isArray(msg.content)
						? msg.content.filter((c: { type?: string }) => c?.type === "toolCall").length
						: 0,
					failed: msg.stopReason === "error" || msg.stopReason === "aborted",
					contextPercent: contextPercent(session),
					usage:
						msg.usage && msg.provider && msg.model
							? { provider: msg.provider, model: msg.model, usage: msg.usage }
							: undefined,
				});
				break;
			}
			case "compaction_end":
				if (event.result && !event.aborted) emit({ type: "compacted" });
				break;
			case "auto_retry_start":
				emit({ type: "retry", text: `retry ${event.attempt}/${event.maxAttempts}: ${event.errorMessage}` });
				break;
			case "agent_settled":
				emit({
					type: "settled",
					aborted: event.aborted,
					text: session.getLastAssistantText(),
					error: event.aborted ? undefined : lastError,
				});
				break;
		}
	});

	return {
		get sessionFile() {
			return session.sessionManager.getSessionFile();
		},
		// "steer" applies only while a run is active; otherwise this starts a new run.
		prompt: (text) => {
			endLaunch();
			launching = new Promise<void>((resolve) => {
				launched = resolve;
			});
			const mine = launching;
			const done = () => {
				if (launching === mine) endLaunch();
			};
			return session
				.prompt(text, {
					expandPromptTemplates: false,
					streamingBehavior: "steer",
					source: "extension",
					preflightResult: done,
				})
				.finally(done);
		},
		steer: async (raw) => {
			// Without the reminder the final message tends to cover only the last instruction.
			const text = `${raw}\n\n(Instruction added while you work. Your final message must still report on the whole task.)`;
			if (session.isStreaming) {
				await session.steer(text, undefined, { source: "extension" });
				return true;
			}
			// No run and none starting: it just ended. The manager continues the task instead; a
			// prompt sent now would start a run nobody tracks.
			if (!launching) return false;
			// The run is still starting: pi queues this prompt into it.
			// Not awaited: prompt() resolves only after the whole run.
			void session
				.prompt(text, { expandPromptTemplates: false, streamingBehavior: "steer", source: "extension" })
				.catch(() => {});
			return true;
		},
		abort: async () => {
			// pi drops an abort that arrives before the run exists, and the run would then go on
			// untracked. Wait until it has started; the timer lets pi enter the run first.
			if (launching) {
				// Bounded, in case an input hook of another extension never returns.
				await Promise.race([launching, new Promise<void>((resolve) => setTimeout(resolve, 10_000).unref())]);
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
			}
			await session.abort();
		},
		dispose: async () => {
			if (disposed) return;
			disposed = true;
			unsubscribe();
			try {
				// Lets extensions clean up (MCP servers disconnect, child processes end).
				const runner = session.extensionRunner;
				if (runner.hasHandlers("session_shutdown")) await runner.emit({ type: "session_shutdown", reason: "quit" });
			} catch {
				// A failing extension must not keep the session alive.
			}
			session.dispose();
		},
	};
}

/** Identifies a tool call by tool and arguments: equal keys are repeats of the same call. */
export function callKey(tool: string, args: unknown): string {
	let json: string;
	try {
		json = JSON.stringify(args) ?? "";
	} catch {
		json = String(args);
	}
	return createHash("sha1").update(tool).update("\0").update(json).digest("hex").slice(0, 16);
}

function contextPercent(session: AgentSession): number | undefined {
	try {
		const percent = session.getContextUsage()?.percent;
		return typeof percent === "number" ? Math.round(percent) : undefined;
	} catch {
		return undefined;
	}
}

/** Text of a message content (string or content blocks). */
export function textOf(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.filter((c): c is { type: "text"; text: string } => c?.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join("\n")
		.trim();
}

/** Short human summary of tool arguments, e.g. a path or command. */
export function summarizeArgs(args: unknown, tool?: string): string {
	if (!args || typeof args !== "object") return "";
	const a = args as Record<string, unknown>;
	if (tool === "watch") {
		// What it waits for: "logs/server.log /ERROR/" or "$ curl -sf …/health".
		const target = typeof a.file === "string" ? a.file : typeof a.command === "string" ? `$ ${a.command}` : "a message";
		const pattern = typeof a.pattern === "string" && a.pattern ? ` /${a.pattern}/` : "";
		const line = `${target}${pattern}`.replace(/\s+/g, " ").trim();
		return line.length > 80 ? `${line.slice(0, 79)}…` : line;
	}
	for (const key of ["command", "path", "file_path", "file", "pattern", "query", "url", "code"]) {
		const value = a[key];
		if (typeof value === "string") {
			const line = value.replace(/\s+/g, " ").trim();
			return line.length > 60 ? `${line.slice(0, 59)}…` : line;
		}
	}
	return "";
}
