/**
 * Subagents as in-process pi SDK sessions (`createAgentSession`). No subprocess, no RPC.
 */
import {
	type AgentSession,
	type AgentSessionEvent,
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	type InlineExtension,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { SUBAGENT_PROMPT, oneLine } from "./prompt.ts";
import type { SessionFactory, SubagentEvent, SubagentHandle, ThinkingLevel } from "./task-manager.ts";

export interface SubagentOptions {
	/** pi's global config directory. Default `~/.pi/agent`. */
	agentDir?: string;
	/** Tool allowlist for subagents (pi tool names or patterns). Default: pi's defaults. */
	tools?: string[];
	/** Thinking level when neither the task nor the main session sets one. */
	thinkingLevel?: ThinkingLevel;
	/** Extra text appended to the subagent system prompt. */
	appendSystemPrompt?: string[];
	/** Replace the built-in subagent prompt. */
	systemPrompt?: string;
	/**
	 * Extensions loaded into every subagent. Discovered extensions (settings, ~/.pi/agent/extensions,
	 * .pi/extensions) are never loaded, so subagents cannot delegate again.
	 */
	extensions?: InlineExtension[];
	/** Load AGENTS.md / CLAUDE.md context files. Default true. */
	contextFiles?: boolean;
	/** Load skills. Default true. */
	skills?: boolean;
	/** Called with every raw session event, e.g. for logging. */
	onSessionEvent?: (taskId: string, event: AgentSessionEvent) => void;
}

/** Builds the session factory the TaskManager uses. */
export function createSdkSessionFactory(options: SubagentOptions = {}): SessionFactory {
	return async (task, spec, emit) => {
		const agentDir = options.agentDir ?? getAgentDir();
		const loader = new DefaultResourceLoader({
			cwd: spec.cwd,
			agentDir,
			noExtensions: true,
			extensionFactories: options.extensions ?? [],
			noContextFiles: options.contextFiles === false,
			noSkills: options.skills === false,
			noPromptTemplates: true,
			noThemes: true,
			packageCommandOutput: "capture",
			appendSystemPrompt: [options.systemPrompt ?? SUBAGENT_PROMPT, ...(options.appendSystemPrompt ?? [])],
		});
		await loader.reload();

		const { session } = await createAgentSession({
			cwd: spec.cwd,
			agentDir,
			modelRuntime: spec.modelRuntime,
			model: spec.model,
			thinkingLevel: spec.thinkingLevel ?? options.thinkingLevel,
			tools: options.tools,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(spec.cwd),
		});

		return wrapSession(session, task.id, emit, options.onSessionEvent);
	};
}

/** Maps pi session events to the manager's small event set. Exported for tests. */
export function wrapSession(
	session: AgentSession,
	taskId: string,
	emit: (event: SubagentEvent) => void,
	onSessionEvent?: SubagentOptions["onSessionEvent"],
): SubagentHandle {
	let lastError: string | undefined;

	const unsubscribe = session.subscribe((event) => {
		onSessionEvent?.(taskId, event);
		switch (event.type) {
			case "agent_start":
				lastError = undefined;
				break;
			case "tool_execution_start":
				emit({ type: "tool", name: event.toolName, summary: summarizeArgs(event.args) });
				break;
			case "message_end": {
				const msg = event.message as { role?: string; content?: unknown; usage?: any; stopReason?: string; errorMessage?: string };
				if (msg.role !== "assistant") break;
				lastError = msg.stopReason === "error" ? (msg.errorMessage ?? "model error") : undefined;
				const text = textOf(msg.content);
				if (text) emit({ type: "text", text: oneLine(text, 120) });
				emit({
					type: "turn",
					usage: msg.usage
						? {
								// Count cached prompt tokens too; with prompt caching `input` alone is tiny.
								input: (msg.usage.input ?? 0) + (msg.usage.cacheRead ?? 0) + (msg.usage.cacheWrite ?? 0),
								output: msg.usage.output ?? 0,
								cost: msg.usage.cost?.total ?? 0,
							}
						: undefined,
				});
				break;
			}
			case "auto_retry_start":
				emit({ type: "text", text: `retry ${event.attempt}/${event.maxAttempts}: ${oneLine(event.errorMessage, 80)}` });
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
		// "steer" only applies if a run is active; otherwise this starts a new run.
		prompt: (text) => session.prompt(text, { expandPromptTemplates: false, streamingBehavior: "steer", source: "extension" }),
		steer: async (raw) => {
			// Without this, the final message tends to cover only the last instruction.
			const text = `${raw}\n\n(Instruction added while you work. Your final message must still report on the whole task.)`;
			if (session.isStreaming) return session.steer(text, undefined, { source: "extension" });
			// Run is still starting (pi counts that as busy, so this joins it) or just ended.
			// Not awaited: prompt() would resolve only after the whole run.
			void session
				.prompt(text, { expandPromptTemplates: false, streamingBehavior: "steer", source: "extension" })
				.catch(() => {});
		},
		abort: () => session.abort(),
		dispose: () => {
			unsubscribe();
			session.dispose();
		},
	};
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((c): c is { type: "text"; text: string } => c?.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join(" ")
		.trim();
}

/** Short human summary of tool arguments, e.g. a path or command. */
export function summarizeArgs(args: unknown): string {
	if (!args || typeof args !== "object") return "";
	const a = args as Record<string, unknown>;
	for (const key of ["command", "path", "file_path", "pattern", "query", "url"]) {
		if (typeof a[key] === "string") return oneLine(a[key] as string, 60);
	}
	return "";
}
