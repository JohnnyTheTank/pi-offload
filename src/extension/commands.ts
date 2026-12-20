/**
 * Direct control without the LLM. pi runs extension commands immediately, also while the main
 * agent is streaming.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { formatNote, formatTaskList, oneLine, taskDetail } from "../core/format.ts";
import type { Scratchpad } from "../core/scratchpad.ts";
import { isActive, type TaskManager } from "../core/task-manager.ts";
import { applyWorktree } from "../core/worktree.ts";
import { transcriptTail } from "./tools.ts";

export interface CommandDeps {
	tasks: TaskManager;
	/** Opens the task browser in the TUI (on a task, or on the scratchpad). Returns false where there is no TUI. */
	openBrowser: (ctx: ExtensionCommandContext, open?: { id?: string; notes?: boolean }) => Promise<boolean>;
	/** The shared scratchpad, or undefined when it is turned off. */
	scratchpad: () => Scratchpad | undefined;
	doctor: (ctx: ExtensionCommandContext) => Promise<string>;
	configText: () => string;
	agentsText: () => string;
}

export function registerCommands(pi: ExtensionAPI, deps: CommandDeps): void {
	const { tasks } = deps;
	const show = (ctx: ExtensionCommandContext, text: string, level: "info" | "warning" | "error" = "info") => {
		if (ctx.hasUI) ctx.ui.notify(text, level);
		else console.log(text);
	};
	const idCompletions =
		(filter: "all" | "active" | "steerable", extra: string[] = []) =>
		(prefix: string) => {
			const items = [
				...extra.map((value) => ({ value, label: value })),
				...tasks
					.list()
					.filter((t) =>
						filter === "all"
							? true
							: filter === "active"
								? isActive(t.status)
								: isActive(t.status) || tasks.canContinue(t.id),
					)
					.map((t) => ({ value: t.id, label: t.id, description: `${t.status} · ${oneLine(t.title, 40)}` })),
			];
			const p = prefix.trim();
			// A complete id needs no completion: Enter would accept it instead of running the command.
			if (items.some((i) => i.value === p)) return null;
			const hits = items.filter((i) => i.value.startsWith(p));
			return hits.length ? hits : null;
		};

	pi.registerCommand("tasks", {
		description: "Browse background tasks (TUI), or show one: /tasks [id]",
		getArgumentCompletions: idCompletions("all"),
		handler: async (args, ctx) => {
			const id = args.trim();
			if (await deps.openBrowser(ctx, { id: id || undefined })) return;
			if (!id) return show(ctx, formatTaskList(tasks.list()));
			const task = tasks.get(id);
			if (!task) return show(ctx, `Unknown task "${id}"`, "error");
			show(ctx, taskDetail(task, 1500));
		},
	});

	pi.registerCommand("steer", {
		description: "Send an instruction to a task, or continue a finished one: /steer <id> <message>",
		getArgumentCompletions: idCompletions("steerable"),
		handler: async (args, ctx) => {
			const m = args.trim().match(/^(\S+)\s+([\s\S]+)$/);
			if (!m) return show(ctx, "Usage: /steer <id> <message>", "warning");
			const id = m[1]!;
			const message = m[2]!;
			try {
				const before = tasks.get(id)?.status;
				const task = await tasks.steer(id, message, "user");
				show(ctx, `${task.id}: ${before === "running" ? "steered" : before === "queued" ? "updated" : "continuing"}`);
			} catch (err) {
				show(ctx, (err as Error).message, "error");
			}
		},
	});

	pi.registerCommand("cancel", {
		description: "Cancel a task: /cancel <id|all>",
		getArgumentCompletions: idCompletions("active", ["all"]),
		handler: async (args, ctx) => {
			const id = args.trim();
			if (!id) return show(ctx, "Usage: /cancel <id|all>", "warning");
			try {
				if (id === "all") {
					const done = await tasks.cancelAll("user");
					return show(ctx, done.length ? `Cancelled ${done.map((t) => t.id).join(", ")}` : "No active tasks");
				}
				const task = await tasks.cancel(id, "user");
				show(ctx, `${task.id}: ${task.status}`);
			} catch (err) {
				show(ctx, (err as Error).message, "error");
			}
		},
	});

	pi.registerCommand("scratchpad", {
		description: "Show the scratchpad the background tasks share, or write to it: /scratchpad [text]",
		handler: async (args, ctx) => {
			const pad = deps.scratchpad();
			if (!pad) return show(ctx, 'The scratchpad is turned off (config "scratchpad": "off").', "warning");
			const text = args.trim();
			if (!text) {
				if (await deps.openBrowser(ctx, { notes: true })) return;
				const entries = pad.read({ limit: 50 });
				return show(ctx, entries.length ? entries.map(formatNote).join("\n") : "The scratchpad is empty.");
			}
			try {
				const { entry, deliveredTo } = pad.write({ kind: "user" }, { text });
				show(
					ctx,
					`#${entry.seq} saved${deliveredTo.length ? `; delivered to ${deliveredTo.join(", ")}` : "; no task is running, they see it when they start"}`,
				);
			} catch (err) {
				show(ctx, (err as Error).message, "error");
			}
		},
	});

	const sub = ["doctor", "config", "agents", "log", "apply"];
	const usage = "Usage: /offload doctor | config | agents | log <id> [n] | apply <id>";
	pi.registerCommand("offload", {
		description: "pi-offload: /offload doctor | config | agents | log <id> [n] | apply <id>",
		getArgumentCompletions: (prefix) => {
			const p = prefix.trimStart();
			for (const withId of ["log", "apply"]) {
				if (!p.startsWith(`${withId} `)) continue;
				const rest = p.slice(withId.length + 1);
				return (idCompletions("all")(rest) ?? [])
					.filter((i) => withId === "log" || tasks.get(i.value)?.worktree)
					.map((i) => ({ ...i, value: `${withId} ${i.value}` }));
			}
			if (sub.includes(p.trim())) return null;
			const hits = sub.filter((s) => s.startsWith(p)).map((s) => ({ value: s, label: s }));
			return hits.length ? hits : null;
		},
		handler: async (args, ctx) => {
			const [cmd = "", id, n] = args.trim().split(/\s+/);
			switch (cmd) {
				case "doctor":
					return show(ctx, await deps.doctor(ctx));
				case "config":
					return show(ctx, deps.configText());
				case "agents":
					return show(ctx, deps.agentsText());
				case "log": {
					const task = id ? tasks.get(id) : undefined;
					if (!task) return show(ctx, "Usage: /offload log <id> [entries]", "warning");
					return show(ctx, transcriptTail(tasks.transcript(task.id), Number(n) || 30) || "(empty)");
				}
				case "apply": {
					const task = id ? tasks.get(id) : undefined;
					if (!task) return show(ctx, "Usage: /offload apply <id>", "warning");
					if (!task.worktree)
						return show(ctx, `${task.id} did not run in a worktree: its changes are already here`, "warning");
					if (isActive(task.status))
						return show(ctx, `${task.id} is still ${task.status}; apply it when it is done`, "warning");
					try {
						const { files } = await applyWorktree(task.worktree);
						return show(
							ctx,
							`Applied the changes of ${task.id} to ${task.worktree.repoRoot} (not committed, not staged):\n${files.map((f) => `  ${f}`).join("\n")}`,
						);
					} catch (err) {
						return show(ctx, (err as Error).message, "error");
					}
				}
				default:
					return show(ctx, usage, "warning");
			}
		},
	});
}
