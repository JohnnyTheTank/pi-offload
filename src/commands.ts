import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatTaskList, oneLine, taskDetail } from "./prompt.ts";
import { isActive, type TaskManager } from "./task-manager.ts";

/**
 * Direct control without the LLM. pi runs extension commands immediately,
 * also while the main agent is streaming.
 */
export function registerCommands(pi: ExtensionAPI, tasks: TaskManager): void {
	const idCompletions = (onlyActive: boolean, extra: string[] = []) => (prefix: string) => {
		const items = [
			...extra.map((value) => ({ value, label: value })),
			...tasks
				.list()
				.filter((t) => !onlyActive || isActive(t.status))
				.map((t) => ({ value: t.id, label: t.id, description: `${t.status} · ${oneLine(t.title, 40)}` })),
		];
		const p = prefix.trim();
		const hits = items.filter((i) => i.value.startsWith(p));
		return hits.length ? hits : null;
	};

	/** Tell the main agent what the user did, without starting a turn. */
	const note = (text: string) =>
		pi.sendMessage({ customType: "dispatch-note", content: `[dispatch] ${text}`, display: false }, { deliverAs: "nextTurn" });

	pi.registerCommand("tasks", {
		description: "List background tasks, or show one: /tasks [id]",
		getArgumentCompletions: idCompletions(false),
		handler: async (args, ctx) => {
			const id = args.trim();
			if (!id) return ctx.ui.notify(formatTaskList(tasks.list()), "info");
			const task = tasks.get(id);
			if (!task) return ctx.ui.notify(`Unknown task "${id}"`, "error");
			ctx.ui.notify(taskDetail(task, 1500), "info");
		},
	});

	pi.registerCommand("steer", {
		description: "Send an instruction to a task: /steer <id> <message>",
		getArgumentCompletions: idCompletions(false),
		handler: async (args, ctx) => {
			const m = args.trim().match(/^(\S+)\s+([\s\S]+)$/);
			if (!m) return ctx.ui.notify("Usage: /steer <id> <message>", "warning");
			const [, id, message] = m as unknown as [string, string, string];
			try {
				const before = tasks.get(id)?.status;
				const task = await tasks.steer(id, message);
				ctx.ui.notify(`${task.id}: ${before === "running" ? "steered" : "continuing"}`, "info");
				note(`The user steered task ${task.id} directly: ${message}`);
			} catch (err) {
				ctx.ui.notify((err as Error).message, "error");
			}
		},
	});

	pi.registerCommand("cancel", {
		description: "Cancel a task: /cancel <id|all>",
		getArgumentCompletions: idCompletions(true, ["all"]),
		handler: async (args, ctx) => {
			const id = args.trim();
			if (!id) return ctx.ui.notify("Usage: /cancel <id|all>", "warning");
			try {
				if (id === "all") {
					const done = await tasks.cancelAll("user");
					ctx.ui.notify(done.length ? `Cancelled ${done.map((t) => t.id).join(", ")}` : "No active tasks", "info");
					return;
				}
				const task = await tasks.cancel(id, "user");
				ctx.ui.notify(`${task.id}: ${task.status}`, "info");
			} catch (err) {
				ctx.ui.notify((err as Error).message, "error");
			}
		},
	});
}
