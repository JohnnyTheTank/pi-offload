import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { registerCommands } from "./commands.ts";
import { resolveModelSpec } from "./model-spec.ts";
import { DELEGATION_PROMPT, resultMessage, taskLine } from "./prompt.ts";
import { createSdkSessionFactory, type SubagentOptions } from "./subagent-session.ts";
import { type SessionFactory, type Task, TaskManager, type ThinkingLevel } from "./task-manager.ts";
import { registerTools } from "./tools.ts";
import { attachTui, registerRenderers, type ResultDetails } from "./tui.ts";

export interface DispatchOptions {
	/** Subagents running at the same time. Default 4. */
	maxConcurrent?: number;
	/** Finished tasks kept alive for continuation. Default 20. */
	maxRetained?: number;
	/**
	 * Model/auth runtime for subagents. Default: the main session's runtime, so subagents
	 * use the same credentials and providers; if that is not reachable, pi's default from agentDir.
	 */
	modelRuntime?: ModelRuntime;
	/**
	 * Subagent model: a Model, or "provider/id[:thinking]" like "anthropic/claude-sonnet-5-5:medium".
	 * Default: the `--subagent-model` flag, then env PI_DISPATCH_SUBAGENT_MODEL, then the main model.
	 */
	model?: Model<any> | string;
	/** Subagent thinking level. Default: from the model string, else the main session's level. */
	thinkingLevel?: ThinkingLevel;
	/** How subagent sessions are built (tools, prompt, extensions...). */
	subagent?: SubagentOptions;
	/** Replace the session factory entirely (tests, custom runtimes). */
	createSession?: SessionFactory;
	/** Text appended to the main system prompt. `false` disables it. */
	delegationPrompt?: string | false;
	/** Max characters of a result put into the main context. Default 8000. */
	resultMaxChars?: number;
	/** Register /tasks, /steer, /cancel. Default true. */
	commands?: boolean;
}

export interface Dispatch {
	/** pi extension factory: pass to `pi -e`, a pi package, or `extensionFactories` in the SDK. */
	extension: ExtensionFactory;
	/** Direct access for SDK hosts: start, steer, cancel, list, events. */
	tasks: TaskManager;
}

const SUBAGENT_MODEL_FLAG = "subagent-model";

export function createDispatch(options: DispatchOptions = {}): Dispatch {
	const tasks = new TaskManager({
		createSession: options.createSession ?? createSdkSessionFactory(options.subagent),
		maxConcurrent: options.maxConcurrent,
		maxRetained: options.maxRetained,
	});
	const resultMax = options.resultMaxChars ?? 8000;
	const delegationPrompt = options.delegationPrompt === undefined ? DELEGATION_PROMPT : options.delegationPrompt;

	const extension: ExtensionFactory = (pi: ExtensionAPI) => {
		pi.registerFlag(SUBAGENT_MODEL_FLAG, {
			type: "string",
			description: "Model for pi-dispatch subagents: provider/id[:thinking]",
		});

		const baseSpec = (ctx: ExtensionContext) => {
			const flag = pi.getFlag(SUBAGENT_MODEL_FLAG);
			const configured =
				options.model ?? (typeof flag === "string" && flag ? flag : undefined) ?? process.env.PI_DISPATCH_SUBAGENT_MODEL;
			let model = ctx.model;
			let thinkingLevel = options.thinkingLevel;
			if (typeof configured === "string" && configured.trim()) {
				const resolved = resolveModelSpec(configured, (p, id) => ctx.modelRegistry.find(p, id));
				model = resolved.model;
				thinkingLevel ??= resolved.thinkingLevel;
			} else if (configured) {
				model = configured as Model<any>;
			}
			return {
				cwd: ctx.cwd,
				model,
				thinkingLevel: thinkingLevel ?? (ctx.thinkingLevel as ThinkingLevel | undefined),
				modelRuntime: options.modelRuntime ?? runtimeOf(ctx),
			};
		};

		registerTools(pi, { tasks, baseSpec, resultMax });
		if (options.commands !== false) registerCommands(pi, tasks);
		registerRenderers(pi);

		const onFinished = (task: Task) => {
			pi.events.emit("dispatch:finished", { ...task });
			if (task.status === "cancelled" && task.cancelledBy === "agent") return; // the agent knows already
			const details: ResultDetails = { id: task.id, title: task.title, status: task.status };
			const message = { customType: "dispatch-result", content: resultMessage(task, resultMax), display: true, details };
			// Cancelled by the user: record it in context, but no need to start a turn.
			if (task.status === "cancelled") pi.sendMessage(message, { triggerTurn: false });
			else pi.sendMessage(message, { deliverAs: "steer", triggerTurn: true });
		};
		const onUpdate = (task: Task) => pi.events.emit("dispatch:update", { ...task });
		// Direct steering (/steer, tasks.steer() from an SDK host) bypasses the main agent. Put a note
		// into its context so it understands the result. `triggerTurn: false` appends it now (idle) or
		// after the current turn; "nextTurn" would wait for the next user prompt and miss result turns.
		const onSteered = (task: Task, message: string, by: "agent" | "user") => {
			if (by !== "user") return;
			pi.sendMessage(
				{ customType: "dispatch-note", content: `[dispatch] The user steered task ${task.id} directly: ${message}`, display: false },
				{ triggerTurn: false },
			);
		};
		tasks.on("finished", onFinished);
		tasks.on("update", onUpdate);
		tasks.on("steered", onSteered);

		let stopTui: (() => void) | undefined;
		pi.on("session_start", (_event, ctx) => {
			if (ctx.mode === "tui" && ctx.hasUI) stopTui = attachTui(ctx, tasks);
		});

		if (delegationPrompt) {
			pi.on("before_agent_start", (event) => {
				const active = tasks.active();
				const status = active.length
					? `\n\nBackground tasks right now:\n${active.map((t) => `- ${taskLine(t)}`).join("\n")}`
					: "";
				return { systemPrompt: `${event.systemPrompt}\n\n${delegationPrompt}${status}` };
			});
		}

		pi.on("session_shutdown", async () => {
			stopTui?.();
			stopTui = undefined;
			tasks.off("finished", onFinished);
			tasks.off("update", onUpdate);
			tasks.off("steered", onSteered);
			await tasks.shutdown();
		});
	};

	return { extension, tasks };
}

/**
 * The main session's ModelRuntime. ExtensionContext exposes only the ModelRegistry,
 * which wraps the runtime in a TS-private field; reuse it so subagents share credentials,
 * OAuth refresh and providers registered by other extensions.
 */
function runtimeOf(ctx: ExtensionContext): ModelRuntime | undefined {
	const runtime = (ctx.modelRegistry as unknown as { runtime?: ModelRuntime } | undefined)?.runtime;
	return runtime && typeof (runtime as { getModel?: unknown }).getModel === "function" ? runtime : undefined;
}
