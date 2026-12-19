import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveModelSpec, THINKING_LEVELS } from "./model-spec.ts";
import { formatTaskList, taskDetail } from "./prompt.ts";
import type { TaskManager, TaskSpec, ThinkingLevel } from "./task-manager.ts";

export interface ToolDeps {
	tasks: TaskManager;
	/** Builds the spec defaults (model, runtime...) from the caller's context. */
	baseSpec: (ctx: ExtensionContext) => Omit<TaskSpec, "title" | "prompt">;
	resultMax: number;
}

const text = (t: string, details: Record<string, unknown> = {}) => ({
	content: [{ type: "text" as const, text: t }],
	details,
});

export function registerTools(pi: ExtensionAPI, deps: ToolDeps): void {
	const { tasks } = deps;

	pi.registerTool({
		name: "delegate",
		label: "Delegate",
		description:
			"Start a background subagent for a task and return immediately with its task id. " +
			"The subagent has the normal coding tools and no knowledge of this conversation. " +
			"Its result is delivered later as a message; do not wait or poll.",
		promptSnippet: "Hand off multi-step work to a background subagent and stay responsive",
		promptGuidelines: [
			"Use `delegate` for anything that needs more than one or two quick tool calls; reply briefly to the user afterwards and end your turn.",
		],
		parameters: Type.Object({
			title: Type.String({ description: "Short label, 2-6 words" }),
			task: Type.String({
				description: "Complete, self-contained instructions: goal, relevant files, constraints, definition of done, what to report.",
			}),
			cwd: Type.Optional(Type.String({ description: "Working directory, relative to the current one. Default: current." })),
			model: Type.Optional(
				Type.String({ description: "Only if the user asks for a specific model: provider/id[:thinking]. Default: the configured subagent model." }),
			),
			thinking: Type.Optional(
				Type.Union(
					THINKING_LEVELS.map((l) => Type.Literal(l)),
					{ description: "Only if the user asks for it. Default: the configured level." },
				),
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const base = deps.baseSpec(ctx);
			const spec: TaskSpec = {
				...base,
				title: params.title,
				prompt: params.task,
				cwd: params.cwd ? path.resolve(ctx.cwd, params.cwd) : base.cwd,
			};
			if (params.model) {
				const resolved = resolveModelSpec(params.model, (p, id) => ctx.modelRegistry.find(p, id));
				spec.model = resolved.model;
				if (resolved.thinkingLevel) spec.thinkingLevel = resolved.thinkingLevel;
			}
			if (params.thinking) spec.thinkingLevel = params.thinking as ThinkingLevel;
			const task = tasks.start(spec);
			const where = task.status === "queued" ? `queued (${tasks.maxConcurrent} already running)` : "started";
			return text(
				`Task ${task.id} ${where}. Its result will arrive as a message. Tell the user briefly and end your turn; do not wait.`,
				{ id: task.id, status: task.status },
			);
		},
	});

	pi.registerTool({
		name: "task_status",
		label: "Task status",
		description: "Show background tasks. Without id: one line per task. With id: details and result.",
		promptSnippet: "Check status of background subagent tasks",
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "Task id, e.g. t1" })),
		}),
		async execute(_id, params) {
			if (!params.id) return text(formatTaskList(tasks.list()));
			const task = tasks.get(params.id);
			if (!task) throw new Error(`Unknown task "${params.id}"`);
			return text(taskDetail(task, deps.resultMax), { id: task.id, status: task.status });
		},
	});

	pi.registerTool({
		name: "task_steer",
		label: "Steer task",
		description:
			"Send an instruction to a background task. Running: injected before its next step. " +
			"Finished: the subagent continues with its full context and reports again.",
		promptSnippet: "Redirect or continue a background subagent task",
		parameters: Type.Object({
			id: Type.String({ description: "Task id, e.g. t1" }),
			message: Type.String({ description: "The instruction for the subagent" }),
		}),
		async execute(_id, params) {
			const before = tasks.get(params.id)?.status;
			const task = await tasks.steer(params.id, params.message, "agent");
			const how = before === "running" ? "sent to the running subagent" : before === "queued" ? "added to the queued task" : "task continues";
			return text(`Task ${task.id}: ${how}.`, { id: task.id, status: task.status });
		},
	});

	pi.registerTool({
		name: "task_cancel",
		label: "Cancel task",
		description: "Cancel a queued or running background task. Use id \"all\" to cancel every active task.",
		promptSnippet: "Cancel a background subagent task",
		parameters: Type.Object({
			id: Type.String({ description: 'Task id, e.g. t1, or "all"' }),
		}),
		async execute(_id, params) {
			if (params.id.trim().toLowerCase() === "all") {
				const cancelled = await tasks.cancelAll("agent");
				return text(cancelled.length ? `Cancelled ${cancelled.map((t) => t.id).join(", ")}.` : "No active tasks.");
			}
			const task = await tasks.cancel(params.id, "agent");
			return text(`Task ${task.id} is ${task.status}.`, { id: task.id, status: task.status });
		},
	});
}
