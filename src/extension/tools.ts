/** The tools the main agent uses to delegate and control background tasks. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatTaskList, taskDetail, transcriptTail } from "../core/format.ts";
import { delegatedText, steeredText, unknownTaskText } from "../core/texts.ts";
import { DELEGATE, type DelegateInput, TASK_CANCEL, TASK_STATUS, TASK_STEER } from "../core/tool-specs.ts";
import type { TaskManager } from "../sdk/task-manager.ts";
import type { TaskSpec } from "../sdk/types.ts";
import { toolRenderers } from "../tui/renderers.ts";

export type { DelegateInput };

export interface ToolDeps {
	tasks: TaskManager;
	/** Builds the full spec for a delegate call (agent, model, limits...). Throws on bad input. */
	buildSpec: (ctx: ExtensionContext, input: DelegateInput) => TaskSpec;
	resultMax: () => number;
}

const reply = (text: string, details: Record<string, unknown> = {}) => ({
	content: [{ type: "text" as const, text }],
	details,
});

export function registerTools(pi: ExtensionAPI, deps: ToolDeps): void {
	const { tasks } = deps;

	pi.registerTool({
		...DELEGATE,
		...toolRenderers("delegate"),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const spec = deps.buildSpec(ctx, params as DelegateInput);
			const task = tasks.start(spec);
			return reply(delegatedText(task, { maxConcurrent: tasks.maxConcurrent, verify: spec.verify }), {
				id: task.id,
				status: task.status,
				agent: task.agent,
				model: task.modelLabel,
				tier: params.tier,
				verify: spec.verify,
			});
		},
	});

	pi.registerTool({
		...TASK_STATUS,
		...toolRenderers("task_status"),
		async execute(_id, params) {
			if (!params.id) return reply(formatTaskList(tasks.list()), { count: tasks.list().length });
			const task = tasks.get(params.id);
			if (!task)
				throw new Error(
					unknownTaskText(
						params.id,
						tasks.list().map((t) => t.id),
					),
				);
			let text = taskDetail(task, deps.resultMax());
			// It has the result now: a copy still waiting to be delivered is dropped.
			if (task.resultText !== undefined || task.error) tasks.markRead(task.id);
			if (params.log)
				text += `\n\nlast ${params.log} transcript entries:\n${transcriptTail(tasks.transcript(task.id), params.log)}`;
			return reply(text, { id: task.id, status: task.status });
		},
	});

	pi.registerTool({
		...TASK_STEER,
		...toolRenderers("task_steer"),
		async execute(_id, params) {
			const before = tasks.get(params.id)?.status;
			const task = await tasks.steer(params.id, params.message, "agent");
			return reply(steeredText(task.id, before), { id: task.id, status: task.status });
		},
	});

	pi.registerTool({
		...TASK_CANCEL,
		...toolRenderers("task_cancel"),
		async execute(_id, params) {
			if (params.id.trim().toLowerCase() === "all") {
				const cancelled = await tasks.cancelAll("agent");
				return reply(cancelled.length ? `Cancelled ${cancelled.map((t) => t.id).join(", ")}.` : "No active tasks.");
			}
			const task = await tasks.cancel(params.id, "agent");
			return reply(`Task ${task.id} is ${task.status}.`, { id: task.id, status: task.status });
		},
	});
}
