/**
 * The `watch` tool for subagents: wait for a line in a file or in a command's output without
 * spending model calls. The wait ends early when a message for the agent arrives, so a task that
 * watches stays as steerable as one that works.
 */
import path from "node:path";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { watchRefusedText } from "../core/texts.ts";
import { WATCH, WATCH_TOOL } from "../core/tool-specs.ts";
import {
	describeWatch,
	type FileCursor,
	WATCH_EVERY_DEFAULT_S,
	WATCH_TIMEOUT_DEFAULT_S,
	WATCH_TIMEOUT_MAX_S,
	waitForMessage,
	watchCommand,
	watchFile,
	watchPattern,
} from "../core/watch.ts";
import { toolRenderers } from "../tui/renderers.ts";

export { WATCH_TOOL };

export interface WatchExtensionOptions {
	/**
	 * Called once with a function that ends a running watch: call it when a message for this agent
	 * arrives (a steer, a scratchpad entry addressed to it). Returns the unsubscribe function.
	 */
	onMessage?: (wake: (reason: string) => void) => () => void;
	/** Timing overrides for tests. */
	pollMs?: number;
	settleMs?: number;
}

export function watchExtension(options: WatchExtensionOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		/** Where each file was read up to, so the next watch misses and repeats nothing. */
		const cursors = new Map<string, FileCursor>();
		const running = new Set<(reason: string) => void>();
		/**
		 * A message came since the last turn ended. pi hands queued messages over only after a turn's
		 * tool calls, so a watch that starts now must return at once instead of sitting on it.
		 */
		let woken: string | undefined;
		const unsubscribe = options.onMessage?.((reason) => {
			woken = reason;
			for (const stop of [...running]) stop(reason);
		});
		// After this event pi collects the queued messages; what came before is on its way.
		pi.on("turn_end", () => {
			woken = undefined;
		});
		/** The tool calls of the current step (the last assistant message): pi runs them side by side. */
		let step: { id: string; name: string }[] = [];
		pi.on("message_end", (event) => {
			const message = event.message as { role?: string; content?: unknown };
			if (message.role !== "assistant" || !Array.isArray(message.content)) return;
			step = message.content
				.filter((b): b is { type: "toolCall"; id: string; name: string } => b?.type === "toolCall")
				.map((b) => ({ id: String(b.id), name: String(b.name) }));
		});
		pi.on("session_shutdown", () => {
			unsubscribe?.();
			for (const stop of [...running]) stop("the session is closing");
		});

		pi.registerTool({
			...WATCH,
			...toolRenderers("watch"),
			async execute(id, params, signal, _onUpdate, ctx) {
				if (params.file && params.command) throw new Error("Give either `file` or `command`, not both.");
				const active = new Set(pi.getActiveTools());
				// An agent restricted to certain tools must not get a shell or file access through `watch`.
				if (params.command && !active.has("bash")) {
					throw new Error("This agent has no shell (`bash`), so `watch` cannot run a command. Watch a file instead.");
				}
				if (params.file && !active.has("read") && !active.has("bash")) {
					throw new Error("This agent may not read files, so `watch` cannot follow one.");
				}
				const pattern = watchPattern(params.pattern, params.ignore_case);
				const timeoutMs = Math.min(params.timeout ?? WATCH_TIMEOUT_DEFAULT_S, WATCH_TIMEOUT_MAX_S) * 1000;
				let stop: (reason: string) => void = () => {};
				const stopped = new Promise<string>((resolve) => {
					stop = resolve;
				});
				running.add(stop);
				if (woken) stop(woken);
				const limits = { timeoutMs, signal, stopped, settleMs: options.settleMs };
				try {
					if (!params.file && !params.command) {
						if (params.pattern) throw new Error("A `pattern` needs a `file` or a `command` to match.");
						// pi runs the calls of one step side by side: a wait started next to other calls begins
						// before their results are in, so a failed command would go unseen until the answer.
						const others = step.filter((c) => c.id !== id && c.name !== "scratchpad_write").map((c) => c.name);
						if (others.length) {
							return {
								content: [
									{
										type: "text" as const,
										text: watchRefusedText(others),
									},
								],
								details: { end: "refused", matches: 0 },
							};
						}
						const outcome = await waitForMessage(limits);
						return {
							content: [{ type: "text" as const, text: describeWatch(outcome, "", "message") }],
							details: { end: outcome.end, matches: 0 },
						};
					}
					if (params.command) {
						const outcome = await watchCommand(params.command, {
							...limits,
							cwd: ctx.cwd,
							pattern,
							everyMs: (params.every ?? WATCH_EVERY_DEFAULT_S) * 1000,
						});
						return {
							content: [
								{ type: "text" as const, text: describeWatch(outcome, `\`${params.command}\``, "command", !!pattern) },
							],
							details: { end: outcome.end, matches: outcome.lines.length + outcome.dropped, runs: outcome.runs },
						};
					}
					const file = path.resolve(ctx.cwd, params.file as string);
					const outcome = await watchFile(file, {
						...limits,
						pattern,
						cursor: cursors.get(file),
						fromStart: params.from_start,
						pollMs: options.pollMs,
					});
					if (outcome.cursor) cursors.set(file, outcome.cursor);
					return {
						content: [
							{ type: "text" as const, text: describeWatch(outcome, params.file as string, "file", !!pattern) },
						],
						details: { end: outcome.end, matches: outcome.lines.length + outcome.dropped },
					};
				} finally {
					running.delete(stop);
				}
			},
		});
	};
}
