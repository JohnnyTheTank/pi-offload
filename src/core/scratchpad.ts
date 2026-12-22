/**
 * A scratchpad shared by the subagents of one main session, the main agent and the user.
 *
 * Entries are short notes: interfaces, decisions, files someone is editing, questions to another
 * task. Readers keep a cursor (the highest entry they have seen), so each reader gets only what is
 * new to it. Delivery is up to subscribers: `write()` asks each one whether it took the entry.
 * No UI and no ExtensionAPI here.
 */
import { EventEmitter } from "node:events";
import type { ScratchpadAuthor, ScratchpadEntry } from "./types.ts";

export const SCRATCHPAD_TEXT_MAX = 2000;
export const SCRATCHPAD_TOPIC_MAX = 60;

export interface ScratchpadWrite {
	text: string;
	topic?: string;
	to?: string[];
	question?: boolean;
}

export interface ScratchpadFilter {
	topic?: string;
	/** Only entries with a higher number. */
	since?: number;
	/** The last n entries. */
	limit?: number;
}

export interface ScratchpadEvents {
	/** An entry was written (not when restored). */
	entry: [entry: ScratchpadEntry, deliveredTo: string[]];
}

/** Takes an entry for one reader. Returns true when it was (or will be) delivered right away. */
export type ScratchpadSubscriber = (entry: ScratchpadEntry) => boolean;

export class ScratchpadError extends Error {
	constructor(
		message: string,
		readonly code: "empty" | "too_long",
	) {
		super(message);
		this.name = "ScratchpadError";
	}
}

export class Scratchpad extends EventEmitter<ScratchpadEvents> {
	private entries: ScratchpadEntry[] = [];
	private readonly cursors = new Map<string, number>();
	private readonly subscribers = new Map<string, ScratchpadSubscriber>();

	get size(): number {
		return this.entries.length;
	}

	/** Highest entry number so far (0 when empty). */
	get last(): number {
		return this.entries.at(-1)?.seq ?? 0;
	}

	write(author: ScratchpadAuthor, input: ScratchpadWrite): { entry: ScratchpadEntry; deliveredTo: string[] } {
		const entry = createEntry(this.last + 1, author, input);
		this.entries.push(entry);
		// The writer's cursor stays: older entries it has not seen stay unread (own ones never are).
		const self = readerOf(author);

		const deliveredTo: string[] = [];
		for (const [reader, take] of this.subscribers) {
			if (reader === self || !isFor(entry, reader)) continue;
			try {
				if (take(entry)) deliveredTo.push(reader);
			} catch {
				// A broken subscriber must not stop the others.
			}
		}
		this.emit("entry", entry, deliveredTo);
		return { entry, deliveredTo };
	}

	/** Entries, oldest first. */
	read(filter: ScratchpadFilter = {}): ScratchpadEntry[] {
		return filterEntries(this.entries, filter);
	}

	/** Entries this reader has not seen, written by others and meant for everyone or for it. */
	unread(reader: string): ScratchpadEntry[] {
		return unreadEntries(this.entries, this.seen(reader), reader);
	}

	seen(reader: string): number {
		return this.cursors.get(reader) ?? 0;
	}

	markSeen(reader: string, seq: number): void {
		if (seq > this.seen(reader)) this.cursors.set(reader, seq);
	}

	/** Receive new entries meant for `reader` as they are written. Returns the unsubscribe function. */
	subscribe(reader: string, take: ScratchpadSubscriber): () => void {
		this.subscribers.set(reader, take);
		return () => {
			if (this.subscribers.get(reader) === take) this.subscribers.delete(reader);
		};
	}

	/** Load entries and cursors of an earlier session. Replaces the current content. */
	restore(entries: readonly ScratchpadEntry[], cursors: Record<string, number> = {}): void {
		const bySeq = new Map<number, ScratchpadEntry>();
		for (const e of entries) if (e && Number.isInteger(e.seq) && typeof e.text === "string") bySeq.set(e.seq, e);
		this.entries = [...bySeq.values()].sort((a, b) => a.seq - b.seq).map((e) => structuredClone(e));
		this.cursors.clear();
		for (const [reader, seq] of Object.entries(cursors)) if (Number.isFinite(seq)) this.cursors.set(reader, seq);
	}

	/** Forget everything (when the main session ends). Subscribers are dropped too. */
	clear(): void {
		this.entries = [];
		this.cursors.clear();
		this.subscribers.clear();
	}
}

/** Builds entry number `seq`. Throws a `ScratchpadError` when the text is empty or too long. */
export function createEntry(seq: number, author: ScratchpadAuthor, input: ScratchpadWrite): ScratchpadEntry {
	const text = input.text.trim();
	if (!text) throw new ScratchpadError("The entry is empty", "empty");
	if (text.length > SCRATCHPAD_TEXT_MAX) {
		throw new ScratchpadError(
			`The entry has ${text.length} characters; the limit is ${SCRATCHPAD_TEXT_MAX}. Write the essentials, or put details in a file and point to it.`,
			"too_long",
		);
	}
	const topic = input.topic?.replace(/\s+/g, " ").trim().slice(0, SCRATCHPAD_TOPIC_MAX) || undefined;
	const entry: ScratchpadEntry = { seq, at: Date.now(), author, text, topic, to: normalizeTargets(input.to) };
	if (input.question) entry.question = true;
	return entry;
}

/** The entries that match, oldest first. */
export function filterEntries(entries: readonly ScratchpadEntry[], filter: ScratchpadFilter): ScratchpadEntry[] {
	const topic = filter.topic?.trim().toLowerCase();
	const list = entries.filter(
		(e) => (filter.since === undefined || e.seq > filter.since) && (!topic || e.topic?.toLowerCase() === topic),
	);
	if (filter.limit === undefined || filter.limit < 0) return list;
	return list.slice(Math.max(0, list.length - filter.limit));
}

/** Entries after number `seen`, written by others and meant for everyone or for this reader. */
export function unreadEntries(entries: readonly ScratchpadEntry[], seen: number, reader: string): ScratchpadEntry[] {
	return entries.filter((e) => e.seq > seen && readerOf(e.author) !== reader && isFor(e, reader));
}

/**
 * The entry number a reader has seen after it was shown `shown`. A reader's cursor is a high-water
 * mark: it moves only when nothing unread lies below what was shown.
 */
export function seenAfterReading(
	shown: readonly ScratchpadEntry[],
	unread: readonly ScratchpadEntry[],
	filter: ScratchpadFilter,
): number | undefined {
	const covered = !filter.topic && (!unread[0] || (shown[0]?.seq ?? Infinity) <= unread[0].seq);
	return covered ? shown.at(-1)?.seq : undefined;
}

/** Reader id of an author: the task id, "main" or "user". */
export function readerOf(author: ScratchpadAuthor): string {
	return author.kind === "task" ? author.id : author.kind;
}

/** Whether an entry is meant for this reader. */
export function isFor(entry: ScratchpadEntry, reader: string): boolean {
	return !entry.to?.length || entry.to.includes(reader);
}

/** Names agents use for the main agent, who also speaks for the user. */
const MAIN_ALIASES = new Set(["main", "dispatcher", "main agent", "main-agent", "orchestrator", "user"]);

function normalizeTargets(to: readonly string[] | undefined): string[] | undefined {
	const ids = [
		...new Set(
			(to ?? [])
				.map((t) => t.trim().toLowerCase())
				.filter(Boolean)
				.map((t) => (MAIN_ALIASES.has(t) ? "main" : /^\d+$/.test(t) ? `t${t}` : t)),
		),
	];
	return ids.length ? ids : undefined;
}
