/**
 * The `watch` tool for subagents: wait for a line in a file or in a command's output without
 * spending model calls. The wait ends early when a message for the agent arrives, so a task that
 * watches stays as steerable as one that works.
 */
import path from "node:path";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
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

export const WATCH_TOOL = "watch";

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
			name: WATCH_TOOL,
			label: "Watch",
			description:
				"Wait until something happens, without using model calls while waiting: a new line in a file that matches a pattern, " +
				"or a command (run every few seconds) whose output matches or changes. Returns the matching lines, or earlier when a " +
				"message for you arrives or the time is up. A second watch of the same file continues where the first one stopped. " +
				"Without `file` and `command` it waits only for a message, such as the answer to your `ask_question`.",
			promptSnippet: "Wait for a line in a file or a command's output without model calls",
			promptGuidelines: [
				'To wait for something (an error in a log, a build or test run to finish, a server to come up, a file to appear) call `watch` instead of looping over `sleep`, `tail` or repeated reads. It costs nothing while it waits and returns the moment it happens. When it returns something the user should hear at once, report it with `scratchpad_write` and `to: ["main"]`, then call `watch` again: it continues after the lines you got, so nothing is missed. Never block in a long shell command; messages for you end a `watch` but not a `sleep`.',
				"`watch` without `file` and `command` waits only for a message for you. Use it when the answer to a question you asked is the only thing left; never as a pause, and never before you have done everything that does not depend on the answer.",
				"Call `watch` on its own, never next to other tool calls in the same step: you must see their results (a failed command, a test run) before you start to wait.",
			],
			parameters: Type.Object({
				file: Type.Optional(
					Type.String({
						description:
							"A file to follow, like `tail -f`: the right choice for a log or any file that grows. It is checked several times a second and every line is seen once, also across calls. On the first watch only lines written after it began count.",
					}),
				),
				command: Type.Optional(
					Type.String({
						description:
							"Instead of `file`, for what only a command can tell: a shell command that returns quickly, run every `every` seconds, e.g. `curl -sf localhost:3000/health`, `git status --short` or `test -f dist/app.js`. Do not use it to read a log; follow the log with `file`.",
					}),
				),
				pattern: Type.Optional(
					Type.String({
						description:
							"JavaScript regular expression; a line that matches ends the wait, e.g. `ERROR|FATAL`. Without it: any new line of the file, or any change of the command's output or exit code.",
					}),
				),
				ignore_case: Type.Optional(Type.Boolean({ description: "Match the pattern without regard to case." })),
				timeout: Type.Optional(
					Type.Number({
						description: `Seconds to wait at most. Default ${WATCH_TIMEOUT_DEFAULT_S}, maximum ${WATCH_TIMEOUT_MAX_S}.`,
						minimum: 1,
					}),
				),
				every: Type.Optional(
					Type.Number({
						description: `With \`command\`: seconds between runs. Default ${WATCH_EVERY_DEFAULT_S}.`,
						minimum: 1,
					}),
				),
				from_start: Type.Optional(
					Type.Boolean({
						description: "With `file`, on the first watch of it: also read the lines that are already there.",
					}),
				),
			}),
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
										text: `Not waiting: you called watch in the same step as ${[...new Set(others)].join(", ")}, so you have not seen their results yet. Check them first. If the answer is then the only thing left, call watch alone in its step.`,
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
