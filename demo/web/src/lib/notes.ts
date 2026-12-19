/** Scratchpad entries in the browser: kept sorted and free of duplicates, and labelled. */
import type { ScratchpadAuthor, ScratchpadEntry } from "../../server/protocol.ts";

/** Adds an entry that arrived over the event stream. Duplicates (same number) are ignored. */
export function addNote(notes: readonly ScratchpadEntry[], entry: ScratchpadEntry): ScratchpadEntry[] {
	if (notes.some((n) => n.seq === entry.seq)) return [...notes];
	const last = notes.at(-1);
	if (!last || last.seq < entry.seq) return [...notes, entry];
	return [...notes, entry].sort((a, b) => a.seq - b.seq);
}

/** `t1 "Build the API"`, `main agent` or `you`. */
export function authorLabel(author: ScratchpadAuthor): string {
	if (author.kind === "task") return `${author.id} "${author.title}"`;
	return author.kind === "main" ? "main agent" : "you";
}

/** How many entries arrived after the one the user saw last, not counting the user's own. */
export function unseenCount(notes: readonly ScratchpadEntry[], seen: number): number {
	return notes.filter((n) => n.seq > seen && n.author.kind !== "user").length;
}
