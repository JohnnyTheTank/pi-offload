/**
 * What the durable engine needs of pi-durable. The host passes its own copy in: signals, documents and
 * tasks built by a second copy of the module are not recognized by the harness, so nothing here may
 * import pi-durable itself. Types only.
 */
import type * as Durable from "@earendil-works/pi-durable";

export type Context = Parameters<Durable.Harness["close"]>[0];

export type DurableModule = Pick<
	typeof Durable,
	| "AgentDoc"
	| "AssistantEntry"
	| "CompactionEntry"
	| "configure"
	| "ConversationIdle"
	| "defineDoc"
	| "defineExtension"
	| "defineSignal"
	| "defineTask"
	| "defineTool"
	| "GenerationTask"
	| "hook"
	| "hookTask"
	| "InboxDoc"
	| "LiveDoc"
	| "section"
	| "SubmissionSettled"
	| "ToolResultEntry"
	| "UsageDoc"
	| "UserEntry"
>;

/** pi-durable, and the one function of its context module the engine calls to stop a command. */
export interface Runtime {
	durable: DurableModule;
	/** `withAbortSignal` of `@earendil-works/chord/context`. */
	withAbortSignal: (signal: AbortSignal, context: Context) => Context;
}

export type ConversationId = Durable.ConversationId;
export type EntryId = Durable.EntryId;
export type EntryRecord = Durable.EntryRecord;
export type TaskId<R = unknown> = Durable.TaskId<R>;
export type Tx = Durable.Tx;
export type Models = Parameters<Durable.ToolRegistration["execute"]>[1]["models"];
export type ToolApi = Durable.ToolExecutionApi;
export type InputDraft = Durable.InputSubmissionDraft;
export type SubmissionDraft = Durable.SubmissionDraft;
export type AnyExtension = Durable.Extension;

/**
 * What reads and changes a session from outside a task: the harness, or a tool while it runs. Both
 * have these methods.
 */
export interface Access {
	commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
	conversation(id: ConversationId, context: Context): Promise<Admitting | undefined>;
	snapshot<T extends Durable.JsonObject>(
		token: Durable.ConversationDocToken<T>,
		id: ConversationId,
		context: Context,
	): Promise<Readonly<T> | undefined>;
	waitForTask(id: TaskId, context: Context): Promise<unknown>;
}

/** The part of a conversation that takes messages inside a commit. */
export interface Admitting {
	admit(tx: Tx, submission: SubmissionDraft): Promise<unknown>;
}
