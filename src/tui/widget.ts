/** Live list of active tasks above the editor, and a footer status. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { taskLine } from "../core/format.ts";
import type { TaskManager } from "../core/task-manager.ts";

const KEY = "pi-offload";

/** Keeps the widget and footer status in sync with the tasks. Returns a stop function. */
export function attachWidget(
	ctx: ExtensionContext,
	tasks: TaskManager,
	options: { shortcut?: string } = {},
): () => void {
	const hint = `  /tasks${options.shortcut ? ` (${options.shortcut})` : ""} · /steer <id> <msg> · /cancel <id|all>`;
	const render = () => {
		const active = tasks.active();
		if (!active.length) {
			ctx.ui.setWidget(KEY, undefined);
			ctx.ui.setStatus(KEY, undefined);
			return;
		}
		const theme = ctx.ui.theme;
		const now = Date.now();
		const lines = active.map((t) => {
			const line = taskLine(t, now);
			return t.status === "running" ? theme.fg("accent", line) : theme.fg("dim", line);
		});
		lines.push(theme.fg("dim", hint));
		ctx.ui.setWidget(KEY, lines);
		const running = active.filter((t) => t.status === "running").length;
		const queued = active.length - running;
		ctx.ui.setStatus(KEY, `⚙ ${running} running${queued ? `, ${queued} queued` : ""}`);
	};

	// The context goes stale when the session ends; stop instead of throwing from a timer.
	const safeRender = () => {
		try {
			render();
		} catch {
			stop();
		}
	};
	const onUpdate = () => safeRender();
	tasks.on("update", onUpdate);
	// Refresh elapsed times.
	const timer = setInterval(() => {
		if (tasks.active().length) safeRender();
	}, 1000);
	timer.unref?.();
	safeRender();

	function stop() {
		clearInterval(timer);
		tasks.off("update", onUpdate);
	}

	return () => {
		stop();
		try {
			ctx.ui.setWidget(KEY, undefined);
			ctx.ui.setStatus(KEY, undefined);
		} catch {
			// ctx may be stale during shutdown.
		}
	};
}
