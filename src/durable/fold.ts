/** Reads a subagent's conversation: what it did (for the task's numbers) and its transcript. */
import { oneLine } from "../core/format.ts";
import { callKey, summarizeArgs, textOf } from "../core/messages.ts";
import type { TranscriptEntry } from "../core/types.ts";
import { type BoardTask, type Child, type Docs, json } from "./docs.ts";
import type { ConversationId, DurableModule, EntryId, EntryRecord, Models, Tx } from "./runtime.ts";

type Message = {
	role: string;
	content: unknown;
	timestamp?: number;
	provider?: string;
	model?: string;
	stopReason?: string;
	usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number };
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
};
type ToolCall = { type: "toolCall"; id: string; name: string; arguments: unknown };

const messageOf = (entry: EntryRecord) => entry.model?.[0] as Message | undefined;
const callsOf = (message: Message): ToolCall[] =>
	Array.isArray(message.content) ? message.content.filter((c) => c?.type === "toolCall") : [];

const PAGE = 200;

/** The entries after `last`, oldest first. */
async function newEntries(tx: Tx, conversationId: ConversationId, last: EntryId | undefined): Promise<EntryRecord[]> {
	const found: EntryRecord[] = [];
	let cursor: Parameters<Tx["scanEntries"]>[2];
	do {
		const page = await tx.scanEntries(
			{ conversationId, order: "ascending", ...(last !== undefined && { minEntryId: last }) },
			PAGE,
			cursor,
		);
		found.push(...page.items.filter((e) => e.id !== last));
		cursor = page.next;
	} while (cursor);
	return found;
}

/** How full the context was after a model call, in percent. */
function contextPercent(message: Message, models: Models | undefined): number | undefined {
	const window = message.provider && message.model && models?.getModel(message.provider, message.model)?.contextWindow;
	const u = message.usage;
	const used = u?.totalTokens || (u?.input ?? 0) + (u?.output ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0);
	return window && used ? Math.min(100, Math.round((used / window) * 100)) : undefined;
}

/**
 * Brings a task's numbers up to date with its conversation. Reads tables, so call it before the
 * commit's first table write.
 */
export async function foldChild(
	tx: Tx,
	record: BoardTask,
	{ durable, docs, models }: { durable: DurableModule; docs: Docs; models?: Models },
): Promise<void> {
	const id = record.child;
	if (id === undefined) return;
	const child: Child = await tx.doc(docs.ChildDoc, id);
	const { task } = record;
	let said: string | undefined;
	for (const entry of await newEntries(tx, id, child.last)) {
		child.last = entry.id;
		if (durable.CompactionEntry.is(entry)) task.compactions = (task.compactions ?? 0) + 1;
		const message = messageOf(entry);
		if (!message) continue;
		if (durable.AssistantEntry.is(entry)) {
			task.turns++;
			said = textOf(message.content) || said;
			const percent = contextPercent(message, models);
			if (percent !== undefined) task.contextPercent = percent;
			for (const call of callsOf(message)) {
				task.toolCalls++;
				const summary = summarizeArgs(call.arguments, call.name);
				child.open.push({ id: call.id, name: call.name, summary, key: callKey(call.name, call.arguments) });
			}
		} else if (durable.ToolResultEntry.is(entry)) {
			const call = child.open.find((c) => c.id === message.toolCallId);
			if (!call) continue;
			child.open = json(child.open.filter((c) => c.id !== call.id));
			if (message.isError) {
				if (!child.failedKeys.includes(call.key)) child.failedKeys.push(call.key);
				continue;
			}
			child.failedKeys = child.failedKeys.filter((k) => k !== call.key);
			if (child.doneKeys.includes(call.key)) continue;
			child.doneKeys.push(call.key);
			child.progressAt = Math.max(child.progressAt, message.timestamp ?? 0);
			delete child.idleReported;
		}
	}
	const { models: byModel } = await tx.doc(durable.UsageDoc, id);
	const usage = { input: 0, output: 0, cacheRead: 0, cost: 0 };
	for (const u of Object.values(byModel)) {
		usage.input += u.input + u.cacheWrite;
		usage.output += u.output;
		usage.cacheRead += u.cacheRead;
		usage.cost += u.cost.total;
	}
	task.usage = usage;
	if (task.status !== "running" || !child.since) return;
	const open = child.open.at(-1);
	if (open) task.activity = `${open.name} ${open.summary}`.trim();
	else if (said) task.activity = oneLine(said, 120);
	if (child.failedKeys.length) task.toolErrors = child.failedKeys.length;
	else delete task.toolErrors;
}

/** The text of the last answer of a conversation. */
export async function lastAnswer(tx: Tx, durable: DurableModule, id: ConversationId): Promise<string | undefined> {
	const page = await tx.scanEntries({ conversationId: id, order: "descending" }, PAGE);
	for (const entry of page.items) {
		// An input is older than the answer to it: what came before belongs to an earlier run.
		if (durable.UserEntry.is(entry)) return undefined;
		if (!durable.AssistantEntry.is(entry)) continue;
		const text = textOf(messageOf(entry)?.content);
		if (text) return text;
	}
	return undefined;
}

/** The last entries of a subagent's conversation as a transcript. */
export async function readTranscript(
	tx: Tx,
	durable: DurableModule,
	id: ConversationId,
	limit: number,
): Promise<TranscriptEntry[]> {
	const page = await tx.scanEntries({ conversationId: id, order: "descending" }, limit);
	const out: TranscriptEntry[] = [];
	for (const entry of [...page.items].reverse()) {
		const message = messageOf(entry);
		const at = message?.timestamp ?? 0;
		if (durable.CompactionEntry.is(entry)) out.push({ kind: "info", text: "context compacted", at });
		else if (!message) continue;
		else if (durable.AssistantEntry.is(entry)) {
			const text = textOf(message.content);
			if (text) out.push({ kind: "assistant", text, at });
			for (const c of callsOf(message))
				out.push({ kind: "tool", name: c.name, summary: summarizeArgs(c.arguments, c.name), at });
		} else if (durable.ToolResultEntry.is(entry)) {
			const text = textOf(message.content);
			out.push({ kind: "tool_result", name: message.toolName ?? "", isError: !!message.isError, text, at });
		} else if (entry.kind === NOTE_ENTRY) out.push({ kind: "note", text: textOf(message.content), at });
		else if (message.role === "user") out.push({ kind: "steer", text: textOf(message.content), at });
	}
	const oldest = await tx.scanEntries({ conversationId: id, order: "ascending" }, PAGE);
	const first = oldest.items.find((e) => durable.UserEntry.is(e));
	const prompt = out.find((e) => e.kind === "steer");
	if (prompt && first && page.items.some((e) => e.id === first.id)) (prompt as { kind: string }).kind = "prompt";
	return out.slice(-limit);
}

/** The kind of an entry that carries scratchpad notes. */
export const NOTE_ENTRY = "offload.note";
