/** What the tools do in the durable engine. Names, descriptions and parameters are those of every engine. */
import path from "node:path";
import { formatTaskList, taskDetail, transcriptTail } from "../core/format.ts";
import {
	delegatedText,
	noteSavedText,
	notesText,
	questionSentText,
	steeredText,
	watchRefusedText,
} from "../core/texts.ts";
import {
	ASK_QUESTION,
	DELEGATE,
	type DelegateInput,
	SCRATCHPAD_READ,
	scratchpadWrite,
	TASK_CANCEL,
	TASK_STATUS,
	TASK_STEER,
	type ToolArgs,
	type ToolSpec,
	WATCH,
	WATCH_TOOL,
} from "../core/tool-specs.ts";
import type { ScratchpadAuthor } from "../core/types.ts";
import {
	describeWatch,
	WATCH_EVERY_DEFAULT_S,
	WATCH_TIMEOUT_DEFAULT_S,
	WATCH_TIMEOUT_MAX_S,
	type WatchOutcome,
	waitForMessage,
	watchCommand,
	watchFile,
	watchPattern,
} from "../core/watch.ts";
import { type Child, skipDowntime } from "./docs.ts";
import { authorOf, type Engine, now, openChild } from "./engine.ts";
import { envHost } from "./env-host.ts";
import type { Context, ToolApi } from "./runtime.ts";
import { SEARCH_TOOLS } from "./search.ts";
import { DurableTasks, type MainAgent } from "./tasks.ts";

export interface ToolReply {
	text: string;
	details: Record<string, string | number | boolean | string[] | undefined>;
}

/** A tool without the shape its host wants: a durable tool, or a member of a Pi Roam tool kind. */
export interface NeutralTool {
	spec: ToolSpec;
	/**
	 * Offered to the main agent, to subagents, or to both. `search`: to subagents whose agent file names
	 * it, when the host has no tool of that name.
	 */
	for: "main" | "task" | "both" | "search";
	/** Safe to run again after a crash. */
	replay: "safe" | "unsafe";
	run(args: unknown, api: ToolApi, context: Context): Promise<ToolReply>;
}

const tool = <S extends ToolSpec>(
	spec: S,
	options: Pick<NeutralTool, "for">,
	run: (args: ToolArgs<S>, api: ToolApi, context: Context) => Promise<ToolReply>,
): NeutralTool => ({ spec, replay: "safe", ...options, run: run as NeutralTool["run"] });

/** The model, directory and thinking level of the calling agent. */
export async function mainAgentOf(api: ToolApi, context: Context): Promise<MainAgent> {
	const agent = await api.agent(context);
	const cwd = api.env?.cwd ?? agent.cwd;
	if (!cwd) throw new Error("This conversation has no working directory");
	const { model, thinkingLevel } = agent;
	return { ...(model && { model: { provider: model.provider, modelId: model.modelId } }), thinkingLevel, cwd };
}

export function createTools(engine: Engine): NeutralTool[] {
	const { docs, durable, timing } = engine;
	const mine = (api: ToolApi) => new DurableTasks(engine, api, api.conversationId, api.models);

	/** The calling subagent and the tasks it belongs to. Undefined for the main agent. */
	const subagent = async (api: ToolApi, context: Context) => {
		const child = (await api.snapshot(docs.ChildDoc, api.conversationId, context)) as Child | undefined;
		if (!child?.taskId) return undefined;
		const board = await api.snapshot(docs.BoardDoc, child.parentId, context);
		const title = board?.tasks[child.taskId]?.task.title ?? child.taskId;
		return { child, title, tasks: new DurableTasks(engine, api, child.parentId, api.models) };
	};
	const requireSubagent = async (api: ToolApi, context: Context) => {
		const found = await subagent(api, context);
		if (!found) throw new Error("Only a background subagent can use this tool");
		return found;
	};
	/** Whoever calls a scratchpad tool, and where the scratchpad is. */
	const caller = async (api: ToolApi, context: Context) => {
		const found = await subagent(api, context);
		const author: ScratchpadAuthor = found ? authorOf(found.child.taskId, found.title) : { kind: "main" };
		return { author, reader: found?.child.taskId ?? "main", tasks: found?.tasks ?? mine(api) };
	};

	const tools: NeutralTool[] = [
		tool(DELEGATE, { for: "main" }, async (args, api, context) => {
			if (await subagent(api, context)) throw new Error("A background subagent cannot delegate");
			const input = args as DelegateInput;
			const task = await mine(api).start(input, await mainAgentOf(api, context), context, api.taskId);
			const { maxConcurrent } = engine.config();
			return {
				text: delegatedText(task, { maxConcurrent, verify: input.verify }),
				details: { id: task.id, status: task.status, ...(task.modelLabel && { model: task.modelLabel }) },
			};
		}),
		tool(TASK_STATUS, { for: "main" }, async ({ id, log }, api, context) => {
			const tasks = mine(api);
			if (!id) {
				const all = await tasks.list(context);
				return { text: formatTaskList(all), details: { count: all.length } };
			}
			const task = await tasks.get(id, context);
			let text = taskDetail(task, engine.config().resultMaxChars);
			await tasks.markRead(task.id, context);
			if (log) {
				const entries = await tasks.transcript(task.id, log, context);
				text += `\n\nlast ${log} transcript entries:\n${transcriptTail(entries, log)}`;
			}
			return { text, details: { id: task.id, status: task.status } };
		}),
		tool(TASK_STEER, { for: "main" }, async ({ id, message }, api, context) => {
			const { task, before } = await mine(api).steer(id, message, context, api.taskId);
			return { text: steeredText(task.id, before), details: { id: task.id, status: task.status } };
		}),
		tool(TASK_CANCEL, { for: "main" }, async ({ id }, api, context) => {
			const tasks = mine(api);
			if (id.trim().toLowerCase() === "all") {
				const ids = (await tasks.cancelAll("agent", context)).map((t) => t.id);
				return { text: ids.length ? `Cancelled ${ids.join(", ")}.` : "No active tasks.", details: { ids } };
			}
			const task = await tasks.cancel(id, "agent", context);
			return { text: `Task ${task.id} is ${task.status}.`, details: { id: task.id, status: task.status } };
		}),
	];

	if (engine.config().scratchpad !== "off") {
		for (const isTask of [false, true]) {
			tools.push(
				tool(scratchpadWrite(isTask), { for: isTask ? "task" : "main" }, async (args, api, context) => {
					const { tasks, author } = await caller(api, context);
					const { entry, deliveredTo } = await tasks.write(author, args, context, api.taskId);
					return { text: noteSavedText(entry, deliveredTo), details: { seq: entry.seq, deliveredTo } };
				}),
			);
		}
		tools.push(
			tool(SCRATCHPAD_READ, { for: "both" }, async ({ topic, since, limit }, api, context) => {
				const { tasks, reader } = await caller(api, context);
				const { entries, total, empty } = await tasks.read(reader, { topic, since, limit: limit ?? 50 }, context);
				return { text: notesText(entries, total, empty), details: { count: entries.length } };
			}),
			tool(ASK_QUESTION, { for: "task" }, async ({ question, to }, api, context) => {
				const { tasks, child, title } = await requireSubagent(api, context);
				const input = { text: question, to: to?.length ? to : ["main"], question: true };
				const { entry, deliveredTo } = await tasks.write(authorOf(child.taskId, title), input, context, api.taskId);
				return { text: questionSentText(entry, deliveredTo.length > 0), details: { seq: entry.seq, deliveredTo } };
			}),
		);
	}

	/** Runs a wait as time that does not count as work, and ends it when a message for the subagent arrives. */
	const waiting = async (
		api: ToolApi,
		context: Context,
		run: (stopped: Promise<string>) => Promise<WatchOutcome>,
	): Promise<WatchOutcome> => {
		await api.commit(async (tx) => {
			const { watching } = await openChild(engine, tx, api.conversationId);
			if (watching.calls.includes(api.taskId)) return;
			if (!watching.calls.length) watching.since = now();
			watching.calls.push(api.taskId);
		}, context);
		let over = false;
		const stopped = (async () => {
			while (!over) {
				const inbox = await api.snapshot(durable.InboxDoc, api.conversationId, context);
				if (inbox?.items.length) return "a message for you arrived";
				await new Promise<void>((resolve) => void setTimeout(resolve, timing.pollMs).unref?.());
			}
			return "over";
		})();
		// The session closing ends the wait anyway.
		stopped.catch(() => {});
		try {
			return await run(stopped);
		} finally {
			over = true;
			if (!context.abortSignal?.aborted) {
				await api.commit(async (tx) => {
					const child = await openChild(engine, tx, api.conversationId);
					skipDowntime(child, now(), timing.lateMs);
					const calls = child.watching.calls.filter((c) => c !== api.taskId);
					if (!calls.length && child.watching.calls.length) child.watchedMs += now() - child.watching.since;
					child.watching.calls = calls;
					child.progressAt = now();
				}, context);
			}
		}
	};

	tools.push(
		tool(WATCH, { for: "task" }, async (args, api, context) => {
			if (args.file && args.command) throw new Error("Give either `file` or `command`, not both.");
			const { child } = await requireSubagent(api, context);
			const names = new Set((await api.agent(context)).callable.map((t) => t.name));
			// An agent restricted to certain tools must not get a shell or file access through `watch`.
			const board = await api.snapshot(docs.BoardDoc, child.parentId, context);
			const restricted = !!board?.tasks[child.taskId]?.spec.tools;
			if (restricted && args.command && !names.has("bash"))
				throw new Error("This agent has no shell (`bash`), so `watch` cannot run a command. Watch a file instead.");
			if (restricted && args.file && !names.has("read") && !names.has("bash"))
				throw new Error("This agent may not read files, so `watch` cannot follow one.");
			const pattern = watchPattern(args.pattern, args.ignore_case);
			const timeoutMs = Math.min(args.timeout ?? WATCH_TIMEOUT_DEFAULT_S, WATCH_TIMEOUT_MAX_S) * 1000;
			// A wait that runs again after a crash ends when the first one would have.
			const until = await api.memo("until", api.now() + timeoutMs, context);
			const limits = { timeoutMs: Math.max(0, until - api.now()), signal: context.abortSignal };
			const details = (o: WatchOutcome) => ({ end: o.end, matches: o.lines.length + o.dropped });

			if (!args.file && !args.command) {
				if (args.pattern) throw new Error("A `pattern` needs a `file` or a `command` to match.");
				// The calls of a step run side by side: this wait would begin before their results are in.
				const live = await api.snapshot(durable.LiveDoc, api.conversationId, context);
				const others = (live?.tools ?? [])
					.map((t) => t.name)
					.filter((name) => name !== WATCH_TOOL && name !== "scratchpad_write");
				if (others.length && live?.tools?.some((t) => t.taskId === api.taskId))
					return { text: watchRefusedText(others), details: { end: "refused", matches: 0 } };
				const outcome = await waiting(api, context, (stopped) => waitForMessage({ ...limits, stopped }));
				return { text: describeWatch(outcome, "", "message"), details: details(outcome) };
			}
			if (!api.env) throw new Error("This conversation has no environment to watch");
			const host = envHost(api.env, context, engine.runtime.withAbortSignal);
			const { cwd } = api.env;
			if (args.command) {
				const { command } = args;
				const everyMs = (args.every ?? WATCH_EVERY_DEFAULT_S) * 1000;
				const outcome = await waiting(api, context, (stopped) =>
					watchCommand(command, { ...limits, stopped, host, cwd, pattern, everyMs }),
				);
				return { text: describeWatch(outcome, `\`${command}\``, "command", !!pattern), details: details(outcome) };
			}
			const file = path.resolve(cwd, args.file!);
			const cursor = child.cursors[file];
			const outcome = await waiting(api, context, (stopped) =>
				watchFile(file, { ...limits, stopped, host, pattern, cursor, fromStart: args.from_start }),
			);
			if (outcome.cursor) {
				const { offset } = outcome.cursor;
				await api.commit(async (tx) => {
					(await openChild(engine, tx, api.conversationId)).cursors[file] = { offset };
				}, context);
			}
			return { text: describeWatch(outcome, args.file!, "file", !!pattern), details: details(outcome) };
		}),
	);
	for (const { spec, run } of SEARCH_TOOLS) {
		tools.push(
			tool(spec, { for: "search" }, async (args, api, context) => {
				if (!api.env) throw new Error("This conversation has no environment to search");
				const host = envHost(api.env, context, engine.runtime.withAbortSignal);
				return { text: await run(args as never, { host, cwd: api.env.cwd }), details: {} };
			}),
		);
	}
	return tools;
}

/** Whether a conversation is a subagent's; then its task's record, for its system prompt. */
export async function subagentRecord(
	engine: Engine,
	read: Pick<ToolApi, "snapshot">,
	id: ToolApi["conversationId"],
	context: Context,
) {
	const child = (await read.snapshot(engine.docs.ChildDoc, id, context)) as Child | undefined;
	if (!child?.taskId) return undefined;
	return (await read.snapshot(engine.docs.BoardDoc, child.parentId, context))?.tasks[child.taskId];
}
