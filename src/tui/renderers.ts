/** Renderers for result messages and the offload tools in pi's TUI. */
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { oneLine } from "../core/format.ts";
import type { TaskStatus } from "../core/types.ts";

export const RESULT_MESSAGE = "offload-result";
export const NOTE_MESSAGE = "offload-note";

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
		let out = theme.fg(statusColor(worst), theme.bold(head));
		const body = rest.join("\n").trim();
		if (body) {
			const lines = body.split("\n");
			const shown = options.expanded ? lines : lines.slice(0, 8);
			out += `\n${shown.join("\n")}`;
			if (shown.length < lines.length) {
				out += `\n${theme.fg("dim", `… ${lines.length - shown.length} more lines (${options.keyHint("app.tools.expand", "to expand")})`)}`;
			}
		}
		return new Text(out, options.outputPad, 0);
	});
}

type ToolResultLike = { content?: { type: string; text?: string }[]; details?: unknown };

function resultText(result: ToolResultLike): string {
	return (result.content ?? [])
		.filter((c) => c.type === "text")
		.map((c) => c.text ?? "")
		.join("\n");
}

/** renderCall/renderResult for the four tools, keyed by tool name. */
export function toolRenderers(name: "delegate" | "task_status" | "task_steer" | "task_cancel") {
	const title = (theme: Theme, label: string, rest: string) =>
		`${theme.fg("toolTitle", theme.bold(label))}${rest ? ` ${theme.fg("muted", rest)}` : ""}`;
	return {
		renderCall(args: Record<string, unknown>, theme: Theme) {
			switch (name) {
				case "delegate": {
					const agent = typeof args.agent === "string" && args.agent !== "general" ? `[${args.agent}] ` : "";
					const iso = args.isolation === "worktree" ? theme.fg("dim", " (worktree)") : "";
					return new Text(title(theme, "delegate", `${agent}${oneLine(String(args.title ?? ""), 60)}`) + iso, 0, 0);
				}
				case "task_status":
					return new Text(title(theme, "task status", String(args.id ?? "all")), 0, 0);
				case "task_steer":
					return new Text(title(theme, "steer", `${args.id ?? ""}: ${oneLine(String(args.message ?? ""), 60)}`), 0, 0);
				case "task_cancel":
					return new Text(title(theme, "cancel", String(args.id ?? "")), 0, 0);
			}
		},
		renderResult(result: ToolResultLike, options: { expanded: boolean }, theme: Theme) {
			const text = resultText(result);
			const lines = text.split("\n");
			const shown = options.expanded || name !== "task_status" ? lines : lines.slice(0, 6);
			const more = lines.length - shown.length;
			const body = shown.map((l) => theme.fg("toolOutput", l)).join("\n");
			return new Text(more > 0 ? `${body}\n${theme.fg("dim", `… ${more} more lines`)}` : body, 0, 0);
		},
	};
}
