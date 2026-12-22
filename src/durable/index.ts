/**
 * pi-offload for pi-durable: background subagents as durable tasks. They survive a restart of the
 * process and go on where they were.
 *
 * The host passes its own copy of pi-durable in (see `Runtime`).
 */
import type { Harness } from "@earendil-works/pi-durable";
import { type AgentDefinition, BUILTIN_AGENTS } from "../core/agents.ts";
import { DEFAULT_CONFIG, type OffloadConfig } from "../core/config.ts";
import { TIME_GRACE_MS, VERIFY_TIMEOUT_MS } from "../core/limits.ts";
import { SUBAGENT_PROMPT, worktreePrompt } from "../core/prompts.ts";
import { delegationPrompt } from "../core/texts.ts";
import { type Board, defineDocs, json } from "./docs.ts";
import type { Engine, HostHooks, Timing } from "./engine.ts";
import { defineTasks } from "./run.ts";
import type { Access, AnyExtension, Context, ConversationId, Models, Runtime } from "./runtime.ts";
import { DurableTasks, type MainAgent } from "./tasks.ts";
import { createTools, type NeutralTool, subagentRecord, type ToolReply } from "./tools.ts";

export type { TaskSpec } from "./docs.ts";
export type { ChildSetup, HostHooks, Outgoing, Timing } from "./engine.ts";
export { REPORT_ENTRY } from "./engine.ts";
export { envHost } from "./env-host.ts";
export { NOTE_ENTRY } from "./fold.ts";
export type { Access, DurableModule, Runtime } from "./runtime.ts";
export { DurableTasks, type MainAgent } from "./tasks.ts";
export type { NeutralTool, ToolReply } from "./tools.ts";

export interface DurableOffloadOptions {
	/** Settings over the defaults. A function is asked each time, so changes apply at once. */
	config?: Partial<OffloadConfig> | (() => Partial<OffloadConfig>);
	/** The agents `delegate` can use, e.g. `() => discoverAgents(…).agents`. Default: the built-in ones. */
	agents?: () => readonly AgentDefinition[];
	/** For hosts that create agents their own way. */
	host?: HostHooks;
	/** Time spans; meant for tests. */
	timing?: Partial<Timing>;
}

export interface DurableOffload {
	/**
	 * Install them in the harness's registry, in this order. Tools with equal names come from the last
	 * one, so the main agent gets its own; subagents are set up without the last one. A host with tools
	 * named `grep`, `find` or `ls` leaves the first one out.
	 */
	extensions: readonly [search: AnyExtension, subagent: AnyExtension, main: AnyExtension];
	/**
	 * What the extensions are made of, without the tools: for hosts that offer `tools` their own way and
	 * install the rest under a name of theirs. The sections need no selection: each is empty in
	 * conversations it is not for.
	 */
	parts: Required<Pick<AnyExtension, "tasks" | "hooks" | "sections">>;
	/** The tools without pi-durable's shape. */
	tools: readonly NeutralTool[];
	/** Holds the tasks of every conversation: what a panel watches. */
	BoardDoc: Engine["docs"]["BoardDoc"];
	/** Whether a conversation is a subagent's of pi-offload. */
	isSubagent(access: Pick<Access, "snapshot">, conversationId: ConversationId, context: Context): Promise<boolean>;
	/** The tasks of a conversation, for the host: `offload.tasks(harness, root.id, models)`. */
	tasks(access: Access | Harness, conversationId: ConversationId, models?: Models): DurableTasks;
	/** The rules for delegating, as the main agent's system prompt has them. */
	delegationPrompt(main: Pick<MainAgent, "model" | "thinkingLevel">, models?: Models): string;
}

export type { Board };

const DEFAULT_TIMING: Timing = {
	timeGraceMs: TIME_GRACE_MS,
	verifyTimeoutMs: VERIFY_TIMEOUT_MS,
	pollMs: 500,
	busyMs: 1000,
	watchedMs: 30_000,
	lookMs: 60_000,
	lateMs: 10_000,
};

/** The rules of the tools, which pi's own sessions take from the tools themselves. */
const guidelines = (tools: readonly NeutralTool[]) =>
	tools.flatMap((t) => (t.spec.promptGuidelines ?? []).map((line) => `- ${line}`)).join("\n");

export function createDurableOffload(runtime: Runtime, options: DurableOffloadOptions = {}): DurableOffload {
	const { durable } = runtime;
	const config = (): OffloadConfig => ({
		...DEFAULT_CONFIG,
		...(typeof options.config === "function" ? options.config() : options.config),
	});
	const engine = {
		runtime,
		durable,
		docs: defineDocs(durable),
		Poke: durable.defineSignal({
			name: "offload.poke",
			version: 1,
			schema: { type: "object", properties: {}, additionalProperties: false },
		}),
		config,
		agents: options.agents ?? (() => BUILTIN_AGENTS),
		host: options.host ?? {},
		timing: { ...DEFAULT_TIMING, ...options.timing },
	} as unknown as Engine;

	const { RunTask, Clock, Release, Limit, limits } = defineTasks(engine);
	const start =
		(kind: typeof RunTask | typeof Release): Engine["createRun"] =>
		(tx, input, parentId) =>
			tx.createTask(kind as typeof RunTask, input, {
				ownership: { kind: "conversation" },
				conversationId: parentId,
				background: true,
			});
	engine.createRun = start(RunTask);
	engine.createRelease = start(Release);

	const tools = createTools(engine);
	const offered = (who: "main" | "task") => tools.filter((t) => t.for === who || t.for === "both");
	const search = tools.filter((t) => t.for === "search");
	const define = (t: NeutralTool, deferred: boolean) =>
		durable.defineTool({
			name: t.spec.name,
			description: t.spec.description,
			parameters: t.spec.parameters as never,
			replay: t.replay,
			// Offered to subagents only; a main agent that has the extension too does not see them.
			...(deferred && { deferred: true as const }),
			async execute(args: unknown, api, context) {
				const { text, details } = await t.run(args, api, context);
				return { output: [{ type: "text", text }], details: json(details) as never };
			},
		});

	const promptFor = (tasks: DurableTasks, main: Pick<MainAgent, "model" | "thinkingLevel">) =>
		[delegationPrompt(engine.agents(), tasks.tierLabels(main)), guidelines(offered("main"))].join("\n\n");

	const subagentSection = durable.section("offload-subagent", async ({ conversationId, read }, context) => {
		const record = await subagentRecord(engine, read, conversationId, context);
		if (!record) return undefined;
		const { systemPrompt, promptMode } = record.spec;
		const { worktree } = record.task;
		return [
			promptMode === "replace" ? undefined : `${SUBAGENT_PROMPT}\n${guidelines(offered("task"))}`,
			systemPrompt,
			worktree && worktreePrompt(worktree.branch),
		]
			.filter(Boolean)
			.join("\n\n");
	});
	const delegationSection = durable.section("offload-delegation", async ({ conversationId, agent, read }, context) => {
		if (!config().delegationPrompt || (await subagentRecord(engine, read, conversationId, context))) return undefined;
		return promptFor(new DurableTasks(engine, read as unknown as Access, conversationId), agent);
	});
	const tasks = [RunTask, Clock, Release, Limit];
	engine.searchExtension = durable.defineExtension({
		name: "offload.search",
		tools: search.map((t) => define(t, true)),
	}) as AnyExtension;
	engine.childExtension = durable.defineExtension({
		name: "offload.subagent",
		tools: offered("task").map((t) => define(t, true)),
		hooks: [limits],
		sections: [subagentSection],
	}) as AnyExtension;
	engine.mainExtension = durable.defineExtension({
		name: "offload.main",
		tools: offered("main").map((t) => define(t, false)),
		tasks,
		sections: [delegationSection],
	}) as AnyExtension;

	return {
		extensions: [engine.searchExtension, engine.childExtension, engine.mainExtension],
		parts: {
			tasks,
			hooks: [limits],
			sections: [subagentSection, delegationSection],
		} as unknown as DurableOffload["parts"],
		tools,
		BoardDoc: engine.docs.BoardDoc,
		isSubagent: async (access, conversationId, context) =>
			(await subagentRecord(engine, access as never, conversationId, context)) !== undefined,
		tasks: (access, conversationId, models) =>
			new DurableTasks(engine, access as unknown as Access, conversationId, models),
		delegationPrompt: (main, models) =>
			promptFor(new DurableTasks(engine, undefined as unknown as Access, 0 as ConversationId, models), main),
	};
}

export type { Context as DurableContext, ToolReply as DurableToolReply };
