/** Plain-text formatting of tasks, shared by tools, commands, the widget and SDK hosts. */
import type { ScratchpadAuthor, ScratchpadEntry, Task, TaskStatus, TranscriptEntry, VerifyResult } from "./types.ts";

export function formatDuration(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
	return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

export function elapsed(task: Readonly<Task>, now = Date.now()): string {
	if (!task.startedAt) return "0s";
	return formatDuration((task.endedAt ?? now) - task.startedAt);
}

export function formatTokens(n: number): string {
	if (n < 1000) return String(n);
	if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
	return `${(n / 1_000_000).toFixed(1)}M`;
}

export function formatCost(usd: number): string {
	if (!usd) return "";
	return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

/** Shortens text to `max` characters and says how much was cut. */
export function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	const keep = Math.max(0, max - 40);
	return `${text.slice(0, keep).trimEnd()}\n…[truncated ${text.length - keep} chars]`;
}

export function oneLine(text: string, max = 80): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const ICON: Record<TaskStatus, string> = {
	queued: "○",
	running: "◐",
	done: "✓",
	failed: "✗",
	cancelled: "⊘",
	interrupted: "◌",
};

export function statusIcon(status: TaskStatus): string {
	return ICON[status];
}

/** One line per task, for lists and the widget. */
export function taskLine(task: Readonly<Task>, now = Date.now()): string {
	const agent = task.agent && task.agent !== "general" ? ` [${task.agent}]` : "";
	const parts = [
		`${statusIcon(task.status)} ${task.id}${agent} ${oneLine(task.title, 40)}`,
		`${task.status} ${elapsed(task, now)}`,
	];
	if (task.activity) parts.push(oneLine(task.activity, 60));
	if (task.question) parts.push(`asks: ${oneLine(task.question.text, 60)}`);
	return parts.join(" · ");
}

export function usageLine(task: Readonly<Task>): string {
	const cost = formatCost(task.usage.cost);
	const cached = task.usage.cacheRead ? ` (+${formatTokens(task.usage.cacheRead)} cached)` : "";
	const context = contextNote(task);
	return `turns ${task.turns} · tools ${task.toolCalls} · tokens ${formatTokens(task.usage.input)} in${cached} / ${formatTokens(task.usage.output)} out${cost ? ` · ${cost}` : ""}${context ? ` · ${context}` : ""}`;
}

/** "context 84%, compacted 2×": how much room the subagent has left for a continuation. */
export function contextNote(task: Readonly<Task>): string {
	const parts: string[] = [];
	if (task.contextPercent !== undefined) parts.push(`context ${task.contextPercent}%`);
	if (task.compactions) parts.push(`compacted ${task.compactions}×`);
	return parts.join(", ");
}

export function taskDetail(task: Readonly<Task>, resultMax = 4000): string {
	const lines = [
		`${task.id}: ${task.title}`,
		`status: ${task.status} (${elapsed(task)})${task.agent ? ` · agent ${task.agent}` : ""}${task.modelLabel ? ` · model ${task.modelLabel}` : ""}`,
		`cwd: ${task.cwd}`,
		usageLine(task),
	];
	if (task.worktree)
		lines.push(`worktree: branch ${task.worktree.branch}${task.worktree.removed ? "" : ` at ${task.worktree.path}`}`);
	if (task.activity) lines.push(`now: ${oneLine(task.activity, 120)}`);
	if (task.steers.length) lines.push(`messages: ${task.steers.map((s) => oneLine(s, 60)).join(" | ")}`);
	if (task.question) lines.push(`open question (to ${task.question.to.join(", ")}): ${task.question.text}`);
	if (task.error) lines.push(`error: ${task.error}`);
	if (task.verify) lines.push(`verify: \`${task.verify.command}\` ${verifyOutcome(task.verify)}`);
	if (task.resultText) lines.push("", "result:", truncate(task.resultText, resultMax));
	if (task.resultFile) lines.push(`full result: ${task.resultFile}`);
	return lines.join("\n");
}

export function formatTaskList(tasks: readonly Readonly<Task>[]): string {
	if (!tasks.length) return "No tasks.";
	const now = Date.now();
	return tasks.map((t) => taskLine(t, now)).join("\n");
}

/** How the result message is worded. */
export interface ResultMessageOptions {
	/**
	 * pi exits right after this run (print and json mode): the worktree is removed then and the
	 * task is gone, so `/offload apply` is not offered and the git commands are.
	 */
	endsWithRun?: boolean;
	/** The host has no `/offload apply` command: only the git commands are offered. */
	noApply?: boolean;
}

/** Summary of a worktree branch for result messages. */
export function worktreeSummary(task: Readonly<Task>, options: ResultMessageOptions = {}): string | undefined {
	const wt = task.worktree;
	if (!wt) return undefined;
	const end = options.endsWithRun ? "when pi exits" : "when the task is cleaned up";
	if (!wt.commits) return `Worktree: no changes on branch \`${wt.branch}\`. The branch is deleted ${end}.`;
	const stat = wt.diffstat ? `\n${wt.diffstat.trim()}` : "";
	const where = wt.removed
		? ""
		: options.endsWithRun
			? ` The checkout at ${wt.path} is removed when pi exits; the branch keeps the changes.`
			: ` The checkout stays at ${wt.path} until the task is cleaned up.`;
	const base = wt.base.slice(0, 10);
	const patch = `\`git diff ${base} ${wt.branch} | git apply\``;
	if (wt.snapshot) {
		const bring =
			options.endsWithRun || options.noApply
				? `apply them with ${patch}`
				: `the user runs \`/offload apply ${task.id}\`, or ${patch}`;
		return `Worktree: ${wt.commits} commit(s) on branch \`${wt.branch}\`, started from a snapshot of the uncommitted changes in the checkout (${base}). Review with \`git diff ${base} ${wt.branch}\`. To bring the changes into the checkout, ${bring}. Do not merge the branch: that would commit the snapshot too.${where}${stat}`;
	}
	const apply = options.endsWithRun || options.noApply ? patch : `\`/offload apply ${task.id}\``;
	return `Worktree: ${wt.commits} commit(s) on branch \`${wt.branch}\` (based on ${base}). Review with \`git diff ${base}...${wt.branch}\`, merge with \`git merge ${wt.branch}\`, or apply the changes without a commit with ${apply}.${where}${stat}`;
}

/**
 * Content of the message that reports a finished run to the main agent. `continueRefusal`: why a
 * message would not continue the task (see `TaskManager.continueRefusal`); undefined if it would.
 * The notes state facts only: told what to do next, models tend to poll or start the task again.
 */
export function resultMessage(
	task: Readonly<Task>,
	resultMax: number,
	continueRefusal?: string,
	options: ResultMessageOptions = {},
): string {
	const facts = [`${task.turns} turns`, `${task.toolCalls} tool calls`];
	if (task.toolErrors) facts.push(`${task.toolErrors} failed without a later success`);
	if (task.usage.cost) facts.push(formatCost(task.usage.cost));
	const context = contextNote(task);
	if (context) facts.push(context);
	const head = `[offload] Task ${task.id} "${task.title}" ${task.status} after ${elapsed(task)} (${facts.join(", ")}).`;
	const body: string[] = [head];
	if (task.error) body.push(`Error: ${task.error}`);
	if (task.status === "cancelled")
		body.push(`Cancelled by ${task.cancelledBy === "agent" ? "the main agent" : "the user"}.`);
	if (task.wrappedUp && task.status === "done") {
		body.push(
			`It reached its ${task.wrappedUp === "time" ? "time" : "turn"} limit and was asked to wrap up: the report may leave work undone.`,
		);
	}
	if (task.status === "interrupted" && !task.question) {
		body.push(
			continueRefusal
				? `It cannot be continued (${continueRefusal}).`
				: "task_steer continues it with its full context.",
		);
	}
	if (task.verify && task.status === "done") body.push(verifyLine(task.verify));
	const wt = worktreeSummary(task, options);
	if (wt) body.push(wt);
	if (task.resultText) body.push("", truncate(task.resultText, resultMax));
	else if (task.status === "done") body.push("(The subagent gave no final text.)");
	if (task.resultFile) body.push("", `Full result: ${task.resultFile}`);
	if (task.question) {
		body.push(
			"",
			`Open question from this task (#${task.question.seq}, to ${task.question.to.join(", ")}): ${task.question.text}`,
			continueRefusal
				? `The task cannot be continued (${continueRefusal}): an answer needs a new task.`
				: "An answer sent with task_steer continues the task.",
		);
	}
	return body.join("\n");
}

/** "passed", "failed (exit 1)", "failed (timed out)", "failed (could not run)". */
export function verifyOutcome(v: Readonly<VerifyResult>): string {
	if (v.ok) return "passed";
	return `failed (${v.timedOut ? "timed out" : v.exitCode === null ? "could not run" : `exit ${v.exitCode}`})`;
}

/** The check's outcome for the result message: pi-offload ran it, so it is evidence, unlike the report. */
export function verifyLine(v: Readonly<VerifyResult>): string {
	const rounds = v.fixRuns ? ` after ${v.fixRuns} fix run${v.fixRuns === 1 ? "" : "s"}` : "";
	if (v.ok) return `Verify \`${v.command}\` (run by pi-offload): passed${rounds}.`;
	return [
		`Verify \`${v.command}\` (run by pi-offload): ${verifyOutcome(v)}${rounds}. Treat the report's claims of passing checks with care.`,
		"End of its output:",
		"```",
		v.tail || "(no output)",
		"```",
	].join("\n");
}

/** Sent to a subagent whose `verify` failed: the run continues to fix it. */
export function verifyFixMessage(v: Readonly<VerifyResult>): string {
	return [
		`pi-offload ran the check \`${v.command}\` after your report, and it ${verifyOutcome(v)}. End of its output:`,
		"```",
		v.tail || "(no output)",
		"```",
		"Fix the cause, run the check yourself until it passes, then report again.",
	].join("\n");
}

/** Who wrote a scratchpad entry, e.g. `t2 "Build the API"`, `main agent` or `user`. */
export function noteAuthor(author: ScratchpadAuthor): string {
	if (author.kind === "task") return `${author.id} "${oneLine(author.title, 40)}"`;
	return author.kind === "main" ? "main agent" : "user";
}

/** One scratchpad entry as text: `#7 t1 "Fix tests" → t2 [api]: text`. */
export function formatNote(entry: ScratchpadEntry): string {
	const to = entry.to?.length ? ` → ${entry.to.join(", ")}` : "";
	const topic = entry.topic ? ` [${entry.topic}]` : "";
	return `#${entry.seq} ${noteAuthor(entry.author)}${to}${topic}${entry.question ? " (question)" : ""}: ${entry.text}`;
}

/**
 * Several entries as one block, newest last. Keeps the newest entries within the limits and says
 * how many older ones were left out.
 */
export function notesDigest(entries: readonly ScratchpadEntry[], maxEntries = 40, maxChars = 6000): string {
	const out: string[] = [];
	let chars = 0;
	for (let i = entries.length - 1; i >= 0 && out.length < maxEntries; i--) {
		const line = formatNote(entries[i]!);
		if (out.length && chars + line.length > maxChars) break;
		out.unshift(line);
		chars += line.length + 1;
	}
	const omitted = entries.length - out.length;
	if (omitted > 0) out.unshift(`(${omitted} older entr${omitted === 1 ? "y" : "ies"} left out: use scratchpad_read)`);
	return out.join("\n");
}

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
