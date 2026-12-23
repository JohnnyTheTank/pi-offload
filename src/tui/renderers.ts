/** Renderers for result messages and the offload tools in pi's TUI. */
import { type ExtensionAPI, getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, type MarkdownTheme, Text } from "@earendil-works/pi-tui";
import { oneLine } from "../core/format.ts";
import type { TaskStatus } from "../core/types.ts";

export const RESULT_MESSAGE = "offload-result";
export const NOTE_MESSAGE = "offload-note";
/** Scratchpad digests and deliveries; shown to the user when a task reports to the main agent. */
export const SCRATCHPAD_MESSAGE = "offload-scratchpad";

export interface ResultDetails {
	tasks: { id: string; title: string; status: TaskStatus }[];
}

export function statusColor(status: TaskStatus): "success" | "error" | "warning" | "accent" | "dim" {
	switch (status) {
		case "done":
			return "success";
		case "failed":
			return "error";
		case "running":
			return "accent";
		case "queued":
			return "dim";
		default:
			return "warning";
	}
}

export function registerMessageRenderers(pi: ExtensionAPI): void {
	pi.registerMessageRenderer<ResultDetails>(RESULT_MESSAGE, (message, options, theme) => {
		const statuses = message.details?.tasks.map((t) => t.status) ?? [];
		const worst: TaskStatus = statuses.includes("failed")
			? "failed"
			: statuses.every((s) => s === "done")
				? "done"
				: (statuses[0] ?? "done");
		const content = typeof message.content === "string" ? message.content : "";
		const [head = "", ...rest] = content.split("\n");
		const heading = theme.fg(statusColor(worst), theme.bold(head));
		const body = rest.join("\n").trim();
		if (!body) return new Text(heading, options.outputPad, 0);
		const lines = body.split("\n");
		const shown = options.expanded ? lines : lines.slice(0, 8);
		const more =
			shown.length < lines.length
				? theme.fg(
						"dim",
						`… ${lines.length - shown.length} more lines (${options.keyHint("app.tools.expand", "to expand")})`,
					)
				: "";
		const md = markdownTheme();
		if (!md) return new Text([heading, ...shown, more].filter(Boolean).join("\n"), options.outputPad, 0);
		// Subagent results are markdown; render them like assistant messages.
		const box = new Container();
		box.addChild(new Text(heading, options.outputPad, 0));
		box.addChild(new Markdown(shown.join("\n"), options.outputPad, 0, md));
		if (more) box.addChild(new Text(more, options.outputPad, 0));
		return box;
	});
	pi.registerMessageRenderer(SCRATCHPAD_MESSAGE, (message, options, theme) => {
		const content = typeof message.content === "string" ? message.content : "";
		const entries = content.split("\n").filter((line) => /^#\d+ /.test(line));
		const lines = [theme.fg("accent", theme.bold("✉ scratchpad")), ...(entries.length ? entries : [content])];
		return new Text(lines.join("\n"), options.outputPad, 0);
	});
}

type ToolResultLike = { content?: { type: string; text?: string }[]; details?: unknown };

function resultText(result: ToolResultLike): string {
	return (result.content ?? [])
		.filter((c) => c.type === "text")
		.map((c) => c.text ?? "")
		.join("\n");
}

/** What the user sees of a `delegate` result: the text itself tells the model what to do next. */
function delegatedLine(details: unknown): string | undefined {
	const d = (details ?? {}) as { id?: string; status?: TaskStatus; model?: string; verify?: string };
	if (!d.id) return undefined;
	const parts = [`${d.id} ${d.status === "queued" ? "queued" : "started"}`, d.model, d.verify && `verify: ${d.verify}`];
	return parts.filter(Boolean).join(" · ");
}

/** renderCall/renderResult for the offload tools, keyed by tool name. */
export function toolRenderers(
	name:
		| "delegate"
		| "task_status"
		| "task_steer"
		| "task_cancel"
		| "scratchpad_write"
		| "scratchpad_read"
		| "ask_question"
		| "watch",
) {
	const title = (theme: Theme, label: string, rest: string) =>
		`${theme.fg("toolTitle", theme.bold(label))}${rest ? ` ${theme.fg("muted", rest)}` : ""}`;
	return {
		renderCall(args: Record<string, unknown>, theme: Theme) {
			switch (name) {
				case "delegate": {
					const agent = typeof args.agent === "string" && args.agent !== "general" ? `[${args.agent}] ` : "";
					const notes = [
						args.isolation === "worktree" ? "worktree" : "",
						typeof args.tier === "string" ? args.tier : "",
					]
						.filter(Boolean)
						.join(", ");
					const iso = notes ? theme.fg("dim", ` (${notes})`) : "";
					return new Text(title(theme, "delegate", `${agent}${oneLine(String(args.title ?? ""), 60)}`) + iso, 0, 0);
				}
				case "watch": {
					const target =
						typeof args.command === "string"
							? `$ ${args.command}`
							: typeof args.file === "string"
								? args.file
								: "a message";
					const pattern = typeof args.pattern === "string" && args.pattern ? ` /${args.pattern}/` : "";
					return new Text(title(theme, "watch", `${oneLine(target, 60)}${pattern}`), 0, 0);
				}
				case "ask_question": {
					const to = Array.isArray(args.to) && args.to.length ? `→ ${args.to.join(", ")} ` : "";
					return new Text(title(theme, "ask", `${to}${oneLine(String(args.question ?? ""), 70)}`), 0, 0);
				}
				case "task_status":
					return new Text(title(theme, "task status", String(args.id ?? "all")), 0, 0);
				case "task_steer":
					return new Text(title(theme, "steer", `${args.id ?? ""}: ${oneLine(String(args.message ?? ""), 60)}`), 0, 0);
				case "task_cancel":
					return new Text(title(theme, "cancel", String(args.id ?? "")), 0, 0);
				case "scratchpad_write": {
					const to = Array.isArray(args.to) && args.to.length ? `→ ${args.to.join(", ")} ` : "";
					const topic = typeof args.topic === "string" && args.topic ? `[${args.topic}] ` : "";
					return new Text(title(theme, "scratchpad", `${to}${topic}${oneLine(String(args.text ?? ""), 70)}`), 0, 0);
				}
				case "scratchpad_read": {
					const filter = [args.topic ? `topic ${args.topic}` : "", args.since ? `since #${args.since}` : ""]
						.filter(Boolean)
						.join(", ");
					return new Text(title(theme, "scratchpad read", filter), 0, 0);
				}
			}
		},
		renderResult(result: ToolResultLike, options: { expanded: boolean }, theme: Theme) {
			const started = name === "delegate" && !options.expanded ? delegatedLine(result.details) : undefined;
			if (started) return new Text(theme.fg("toolOutput", started), 0, 0);
			const text = resultText(result);
			const lines = text.split("\n");
			const collapsible = name === "task_status" || name === "scratchpad_read";
			const shown = options.expanded || !collapsible ? lines : lines.slice(0, 6);
			const more = lines.length - shown.length;
			const body = shown.map((l) => theme.fg("toolOutput", l)).join("\n");
			return new Text(more > 0 ? `${body}\n${theme.fg("dim", `… ${more} more lines`)}` : body, 0, 0);
		},
	};
}

/** pi's markdown theme, or undefined where no theme is initialised (some SDK hosts, tests). */
function markdownTheme(): MarkdownTheme | undefined {
	try {
		return getMarkdownTheme();
	} catch {
		return undefined;
	}
}
