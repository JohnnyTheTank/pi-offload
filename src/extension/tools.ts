/** The tools the main agent uses to delegate and control background tasks. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatTaskList, oneLine, taskDetail } from "../core/format.ts";
import { MODEL_TIERS, type ModelTier, THINKING_LEVELS } from "../core/model-spec.ts";
import type { TaskManager } from "../core/task-manager.ts";
import type { Isolation, TaskSpec, ThinkingLevel, TranscriptEntry } from "../core/types.ts";
import { toolRenderers } from "../tui/renderers.ts";

export interface DelegateInput {
	title: string;
	task: string;
	agent?: string;
	cwd?: string;
	tier?: ModelTier;
	model?: string;
	thinking?: ThinkingLevel;
	isolation?: Isolation;
	verify?: string;
}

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

/** The last `n` transcript entries as plain text, for task_status. */
export function transcriptTail(entries: readonly TranscriptEntry[], n: number): string {
	return entries
		.slice(-n)
		.map((e) => {
			switch (e.kind) {
				case "tool":
					return `[tool] ${e.name} ${e.summary}`.trim();
				case "tool_result":
					return `[${e.isError ? "error" : "result"}] ${oneLine(e.text, 200)}`;
				case "assistant":
					return `[assistant] ${oneLine(e.text, 400)}`;
				default:
					return `[${e.kind}] ${oneLine(e.text, 300)}`;
			}
		})
		.join("\n");
}

export function registerTools(pi: ExtensionAPI, deps: ToolDeps): void {
	const { tasks } = deps;

	pi.registerTool({
		name: "delegate",
		label: "Delegate",
		description:
			"Start a background subagent for a task and return immediately with its task id. " +
			"The subagent has the same tools, extensions and MCP servers as you, but no knowledge of this conversation. " +
			"Its result is delivered later as a message; do not wait or poll.",
		promptSnippet: "Hand off multi-step work to a background subagent and stay responsive",
		promptGuidelines: [
			"Use `delegate` for anything that needs more than one or two quick tool calls; reply briefly to the user afterwards and end your turn.",
			"Choose `tier` for every task by what it needs, not by habit: `fast` for watching, polling, lookups and mechanical edits; `strong` for work where a wrong answer is expensive; `standard` for the rest. A task that is too hard for its tier costs more than it saves: when a result is weak or a task fails on `fast`, start it again one tier up.",
			'Use `isolation: "worktree"` when several tasks edit code in parallel or the change is experimental; the result names the branch to review and merge.',
			"When a task changes code and the project has a quick check (tests, type check, lint), pass it as `verify`: pi-offload runs it itself after the task, sends a failure back for one fix, and reports the outcome. Trust that outcome over the subagent's own claims.",
		],
		parameters: Type.Object({
			title: Type.String({ description: "Short label, 2-6 words" }),
			task: Type.String({
				description:
					"Complete, self-contained instructions: goal, relevant files, constraints, definition of done, what to report.",
			}),
			agent: Type.Optional(
				Type.String({ description: 'Agent definition to use, e.g. "scout" or "reviewer". Default: general.' }),
			),
			cwd: Type.Optional(
				Type.String({ description: "Working directory, relative to the current one. Default: current." }),
			),
			isolation: Type.Optional(
				Type.Union([Type.Literal("none"), Type.Literal("worktree")], {
					description: 'Run in a separate git worktree on its own branch ("worktree"). Default: none.',
				}),
			),
			verify: Type.Optional(
				Type.String({
					description:
						"Shell command that checks the work, run by pi-offload in the task's directory after it finishes, e.g. `npm test -- src/csv`. A failure goes back to the subagent to fix. Keep it quick and specific.",
				}),
			),
			tier: Type.Optional(
				Type.Union(
					MODEL_TIERS.map((t) => Type.Literal(t)),
					{
						description:
							"How much model the task needs. fast: watching a log or process, simple lookups, mechanical edits. " +
							"standard (default): normal coding and research. strong: hard debugging, design decisions, reviews of risky changes. " +
							"When in doubt: standard.",
					},
				),
			),
			model: Type.Optional(
				Type.String({
					description: "Only if the user asks for a specific model: provider/id[:thinking]. Otherwise use `tier`.",
				}),
			),
			thinking: Type.Optional(
				Type.Union(
					THINKING_LEVELS.map((l) => Type.Literal(l)),
					{ description: "Only if the user asks for it. Default: the configured level." },
				),
			),
		}),
		...toolRenderers("delegate"),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const spec = deps.buildSpec(ctx, params as DelegateInput);
			const task = tasks.start(spec);
			const where = task.status === "queued" ? `queued (${tasks.maxConcurrent} already running)` : "started";
			const agent = task.agent && task.agent !== "general" ? ` with agent ${task.agent}` : "";
			const model = task.modelLabel ? ` on ${task.modelLabel}` : "";
			const check = spec.verify ? ` pi-offload checks it with \`${spec.verify}\` when it finishes.` : "";
			return reply(
				`Task ${task.id} ${where}${agent}${model}.${check} Its result will arrive as a message. Tell the user briefly and end your turn; do not wait.`,
				{ id: task.id, status: task.status, agent: task.agent, model: task.modelLabel, tier: params.tier },
			);
		},
	});

	pi.registerTool({
		name: "task_status",
		label: "Task status",
		description:
			"Show background tasks. Without id: one line per task. With id: details and result; `log` adds the last N transcript entries (what the subagent did).",
		promptSnippet: "Check status of background subagent tasks",
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "Task id, e.g. t1" })),
			log: Type.Optional(
				Type.Integer({ minimum: 1, maximum: 200, description: "Also show the last N transcript entries" }),
			),
		}),
		...toolRenderers("task_status"),
		async execute(_id, params) {
			if (!params.id) return reply(formatTaskList(tasks.list()), { count: tasks.list().length });
			const task = tasks.get(params.id);
			if (!task)
				throw new Error(
					`Unknown task "${params.id}". Known: ${
						tasks
							.list()
							.map((t) => t.id)
							.join(", ") || "none"
					}`,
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
		...toolRenderers("task_steer"),
		async execute(_id, params) {
			const before = tasks.get(params.id)?.status;
			const task = await tasks.steer(params.id, params.message, "agent");
			const how =
				before === "running"
					? "sent to the running subagent"
					: before === "queued"
						? "added to the queued task"
						: "the task continues; its result will arrive as a message";
			return reply(`Task ${task.id}: ${how}.`, { id: task.id, status: task.status });
		},
	});

	pi.registerTool({
		name: "task_cancel",
		label: "Cancel task",
		description: 'Cancel a queued or running background task. Use id "all" to cancel every active task.',
		promptSnippet: "Cancel a background subagent task",
		parameters: Type.Object({
			id: Type.String({ description: 'Task id, e.g. t1, or "all"' }),
		}),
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
