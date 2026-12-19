import type { Task } from "./task-manager.ts";

/** Appended to the main agent's system prompt. */
export const DELEGATION_PROMPT = `## Background subagents (pi-dispatch)

You are the dispatcher. Your job is to stay responsive to the user while subagents do the heavy work.

- Hand off anything that needs more than one or two quick tool calls (exploring code, multi-file edits, running builds/tests, research) with the \`delegate\` tool. Do small lookups and direct answers yourself.
- \`delegate\` returns at once. After delegating, reply to the user in one or two sentences and end your turn. Never wait, sleep or poll for a task.
- A subagent starts with no knowledge of this conversation: write the task self-contained (goal, relevant files, constraints, what "done" means, what to report back).
- Results arrive on their own as "dispatch-result" messages. Then summarize them for the user and decide on next steps.
- When the user wants to change or stop running work, use \`task_steer\` or \`task_cancel\`. \`task_steer\` on a finished task continues it with its full context.
- Do not start parallel tasks that edit the same files.`;

/** Appended to every subagent's system prompt. */
export const SUBAGENT_PROMPT = `## You are a background subagent

A dispatcher agent gave you this task; the user is not watching you directly.
- Work autonomously to completion. Do not ask questions; make reasonable assumptions and state them.
- Messages that arrive while you work come from the user or dispatcher: follow them, they override earlier instructions.
- Other subagents may work in the same directory at the same time. Changes you did not make are probably theirs: leave them alone and do not revert them.
- Finish with a concise report: what you did, files changed, results of checks, open issues.`;

export function formatDuration(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
	return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

export function elapsed(task: Task, now = Date.now()): string {
	if (!task.startedAt) return "0s";
	return formatDuration((task.endedAt ?? now) - task.startedAt);
}

export function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, Math.max(0, max - 20)).trimEnd()}\n…[truncated ${text.length - max + 20} chars]`;
}

export function oneLine(text: string, max = 80): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const ICON: Record<Task["status"], string> = {
	queued: "○",
	running: "◐",
	done: "✓",
	failed: "✗",
	cancelled: "⊘",
};

export function statusIcon(task: Task): string {
	return ICON[task.status];
}

/** One line per task, for lists and the widget. */
export function taskLine(task: Task, now = Date.now()): string {
	const parts = [`${statusIcon(task)} ${task.id} ${oneLine(task.title, 40)}`, `${task.status} ${elapsed(task, now)}`];
	if (task.activity) parts.push(oneLine(task.activity, 60));
	return parts.join(" · ");
}

export function taskDetail(task: Task, resultMax = 4000): string {
	const lines = [
		`${task.id}: ${task.title}`,
		`status: ${task.status} (${elapsed(task)})${task.modelLabel ? ` · model ${task.modelLabel}` : ""}`,
		`cwd: ${task.cwd}`,
		`turns: ${task.turns} · tool calls: ${task.toolCalls} · tokens in/out: ${task.usage.input}/${task.usage.output}${task.usage.cost ? ` · $${task.usage.cost.toFixed(4)}` : ""}`,
	];
	if (task.activity) lines.push(`now: ${oneLine(task.activity, 120)}`);
	if (task.steers.length) lines.push(`steered: ${task.steers.map((s) => oneLine(s, 60)).join(" | ")}`);
	if (task.error) lines.push(`error: ${task.error}`);
	if (task.resultText) lines.push("", "result:", truncate(task.resultText, resultMax));
	return lines.join("\n");
}

export function formatTaskList(tasks: Task[]): string {
	if (!tasks.length) return "No tasks.";
	const now = Date.now();
	return tasks.map((t) => taskLine(t, now)).join("\n");
}

/** Content of the message that reports a finished run to the main agent. */
export function resultMessage(task: Task, resultMax: number): string {
	const head = `[dispatch] Task ${task.id} "${task.title}" ${task.status} after ${elapsed(task)} (${task.turns} turns, ${task.toolCalls} tool calls).`;
	const body: string[] = [head];
	if (task.error) body.push(`Error: ${task.error}`);
	if (task.status === "cancelled") body.push(`Cancelled by ${task.cancelledBy ?? "user"}.`);
	if (task.resultText) body.push("", truncate(task.resultText, resultMax));
	else if (task.status === "done") body.push("(The subagent gave no final text.)");
	return body.join("\n");
}
