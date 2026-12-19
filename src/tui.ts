/** Optional TUI pieces: live widget, footer status, renderer for result messages. */
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { taskLine } from "./prompt.ts";
import type { Task, TaskManager } from "./task-manager.ts";

const WIDGET = "pi-dispatch";

export interface ResultDetails {
	id: string;
	title: string;
	status: Task["status"];
}

export function registerRenderers(pi: ExtensionAPI): void {
	pi.registerMessageRenderer<ResultDetails>("dispatch-result", (message, options, theme) => {
		const d = message.details;
		const color = d?.status === "done" ? "success" : d?.status === "failed" ? "error" : "warning";
		const content = typeof message.content === "string" ? message.content : "";
		const [head = "", ...rest] = content.split("\n");
		let out = theme.fg(color, theme.bold(head));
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

/** Keeps the widget above the editor and the footer status in sync. Returns a stop function. */
export function attachTui(ctx: ExtensionContext, tasks: TaskManager): () => void {
	const render = () => {
		const active = tasks.active();
		if (!active.length) {
			ctx.ui.setWidget(WIDGET, undefined);
			ctx.ui.setStatus(WIDGET, undefined);
			return;
		}
		const theme: Theme = ctx.ui.theme;
		const now = Date.now();
		const lines = active.map((t) => {
			const line = taskLine(t, now);
			return t.status === "running" ? theme.fg("accent", line) : theme.fg("dim", line);
		});
		lines.push(theme.fg("dim", "  /tasks · /steer <id> <msg> · /cancel <id|all>"));
		ctx.ui.setWidget(WIDGET, lines);
		const running = active.filter((t) => t.status === "running").length;
		const queued = active.length - running;
		ctx.ui.setStatus(WIDGET, `⚙ ${running} running${queued ? `, ${queued} queued` : ""}`);
	};

	const onUpdate = () => render();
	tasks.on("update", onUpdate);
	// Refresh elapsed times.
	const timer = setInterval(() => tasks.active().length && render(), 1000);
	timer.unref?.();
	render();

	return () => {
		clearInterval(timer);
		tasks.off("update", onUpdate);
		try {
			ctx.ui.setWidget(WIDGET, undefined);
			ctx.ui.setStatus(WIDGET, undefined);
		} catch {
			// ctx may already be stale during shutdown.
		}
	};
}
