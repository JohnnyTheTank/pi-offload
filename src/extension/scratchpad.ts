/**
 * The shared scratchpad as a pi extension: the tools `scratchpad_write` and `scratchpad_read`, a
 * digest of unread entries at the start of each run, and (for subagents) delivery of new entries
 * between the turns of a run. The same factory serves subagents and the main agent.
 */
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { readerOf, type Scratchpad, seenAfterReading } from "../core/scratchpad.ts";
import {
	newNotesText,
	noteSavedText,
	notesText,
	questionSentText,
	runStartText,
	type ScratchpadPeer,
} from "../core/texts.ts";
import {
	ASK_QUESTION,
	SCRATCHPAD_READ,
	SCRATCHPAD_TASK_TOOLS,
	SCRATCHPAD_TOOLS,
	SCRATCHPAD_WRITES_MAX,
	SCRATCHPAD_WRITES_WINDOW_MS,
	scratchpadWrite,
} from "../core/tool-specs.ts";
import type { ScratchpadAuthor, ScratchpadEntry } from "../core/types.ts";
import { SCRATCHPAD_MESSAGE, toolRenderers } from "../tui/renderers.ts";

export { SCRATCHPAD_MESSAGE, SCRATCHPAD_TASK_TOOLS, SCRATCHPAD_TOOLS, type ScratchpadPeer };

export interface ScratchpadExtensionOptions {
	/** Deliver new entries while the agent works (subagents with `scratchpad: "push"`). */
	push?: boolean;
	/** The other tasks, listed in the digest at the start of a run. */
	peers?: () => ScratchpadPeer[];
	/** Entries that reached this agent (digest or delivery), e.g. for its transcript. */
	onDelivered?: (entries: ScratchpadEntry[]) => void;
	/** Checked on every use; false turns the tools and the digest off (config `scratchpad: "off"`). */
	enabled?: () => boolean;
}

const reply = (text: string, details: Record<string, unknown> = {}) => ({
	content: [{ type: "text" as const, text }],
	details,
});

export function scratchpadExtension(
	pad: Scratchpad,
	author: ScratchpadAuthor,
	options: ScratchpadExtensionOptions = {},
): ExtensionFactory {
	const reader = readerOf(author);
	const isTask = author.kind === "task";
	const enabled = () => options.enabled?.() ?? true;
	const disabledError = () => new Error('The scratchpad is turned off (config "scratchpad": "off").');

	return (pi: ExtensionAPI) => {
		let running = false;
		/** Times of this agent's recent writes, for the rate limit. */
		let writes: number[] = [];

		/** Calls into pi can come after the session ended; pi then throws. */
		const safe = (fn: () => void) => {
			try {
				fn();
			} catch {
				// Session gone.
			}
		};
		/** Throws when this task wrote too much lately; otherwise counts the write. */
		const allowWrite = () => {
			const now = Date.now();
			writes = writes.filter((at) => now - at < SCRATCHPAD_WRITES_WINDOW_MS);
			if (isTask && writes.length >= SCRATCHPAD_WRITES_MAX) {
				throw new Error(
					`Scratchpad limit reached (${SCRATCHPAD_WRITES_MAX} entries in ${SCRATCHPAD_WRITES_WINDOW_MS / 60_000} minutes). Write less often: collect findings and report them together.`,
				);
			}
			writes.push(now);
		};
		const delivered = (entries: ScratchpadEntry[]) => {
			pad.markSeen(reader, entries.at(-1)!.seq);
			options.onDelivered?.(entries);
		};

		pi.registerTool({
			...scratchpadWrite(isTask),
			...toolRenderers("scratchpad_write"),
			async execute(_id, params) {
				if (!enabled()) throw disabledError();
				allowWrite();
				const { entry, deliveredTo } = pad.write(author, params);
				return reply(noteSavedText(entry, deliveredTo), { seq: entry.seq, deliveredTo });
			},
		});

		if (isTask) {
			pi.registerTool({
				...ASK_QUESTION,
				...toolRenderers("ask_question"),
				async execute(_id, params) {
					if (!enabled()) throw disabledError();
					allowWrite();
					const to = params.to?.length ? params.to : ["main"];
					const { entry, deliveredTo } = pad.write(author, { text: params.question, to, question: true });
					return reply(questionSentText(entry, deliveredTo.length > 0), { seq: entry.seq, deliveredTo });
				},
			});
		}

		pi.registerTool({
			...SCRATCHPAD_READ,
			...toolRenderers("scratchpad_read"),
			async execute(_id, params) {
				if (!enabled()) throw disabledError();
				const filter = { topic: params.topic, since: params.since };
				const entries = pad.read({ ...filter, limit: params.limit ?? 50 });
				const seen = seenAfterReading(entries, pad.unread(reader), filter);
				if (seen !== undefined) pad.markSeen(reader, seen);
				return reply(notesText(entries, pad.read(filter).length, !pad.size), { count: entries.length });
			},
		});

		pi.on("agent_start", () => {
			running = true;
		});
		pi.on("agent_settled", () => {
			running = false;
		});

		// Unread entries (and, for subagents, the other tasks) at the start of every run.
		pi.on("before_agent_start", () => {
			if (!enabled()) return;
			// From here on new entries reach this run (see turn_end below), so writers are told so.
			running = true;
			const unread = pad.unread(reader);
			const peers = isTask ? (options.peers?.() ?? []).filter((p) => p.id !== reader) : [];
			const content = runStartText(peers, unread);
			if (!content) return;
			if (unread.length) delivered(unread);
			return {
				message: {
					customType: SCRATCHPAD_MESSAGE,
					content,
					display: false,
					details: { seqs: unread.map((e) => e.seq) },
				},
			};
		});

		if (options.push) {
			// New entries go in after a turn with tool calls: pi asks for queued messages right after
			// this event, so they arrive with the next model call. A turn without tool calls is the
			// final report; an entry delivered then would cost another turn and replace the report as
			// the task's result. Such entries stay unread for the next run.
			pi.on("turn_end", (event) => {
				if (!enabled() || !event.toolResults.length) return;
				const unread = pad.unread(reader);
				if (!unread.length) return;
				const content = newNotesText(unread);
				safe(() => {
					pi.sendMessage(
						{ customType: SCRATCHPAD_MESSAGE, content, display: false, details: { seqs: unread.map((e) => e.seq) } },
						{ deliverAs: "steer" },
					);
					delivered(unread);
				});
			});
			const unsubscribe = pad.subscribe(reader, () => running);
			pi.on("session_shutdown", () => {
				unsubscribe();
			});
		}
	};
}
