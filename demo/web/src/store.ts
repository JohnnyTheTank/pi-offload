/**
 * Browser state: a mirror of the server, fed by `GET /api/events`, plus what only the browser
 * knows (the selected task, the side panel's view, steers on their way to the main agent, the
 * last error).
 */
import { create } from "zustand";
import type {
	ChatMessage,
	ScratchpadEntry,
	ServerEvents,
	ServerInfo,
	TaskView,
	TranscriptEntry,
} from "../server/protocol.ts";
import { api } from "./lib/api.ts";
import { addNote } from "./lib/notes.ts";

interface State {
	connected: boolean;
	info?: ServerInfo;
	messages: ChatMessage[];
	running: boolean;
	tasks: Record<string, TaskView>;
	/** Loaded transcripts, by task id. */
	transcripts: Record<string, TranscriptEntry[]>;
	selected?: string;
	/** The scratchpad the tasks, the main agent and the user share. */
	notes: ScratchpadEntry[];
	/** What the side panel shows. */
	panel: "tasks" | "scratchpad";
	/** The newest entry the user has seen in the scratchpad view. */
	notesSeen: number;
	/** Texts sent while the main agent works; they show in the chat once it takes them. */
	pendingSteers: string[];
	error?: string;
}

export const useStore = create<State>(() => ({
	connected: false,
	messages: [],
	running: false,
	tasks: {},
	transcripts: {},
	notes: [],
	panel: "tasks",
	notesSeen: 0,
	pendingSteers: [],
}));

const set = useStore.setState;
const get = useStore.getState;

/** Entries that arrive while a transcript loads, merged when it is there. */
const buffered = new Map<string, TranscriptEntry[]>();

/** Opens the event stream. EventSource reconnects by itself; each connect starts with a snapshot. */
export function connect(): () => void {
	const source = new EventSource("/api/events");
	const on = <K extends keyof ServerEvents>(type: K, handle: (data: ServerEvents[K]) => void) =>
		source.addEventListener(type, (e) => handle(JSON.parse((e as MessageEvent<string>).data)));

	on("snapshot", (s) => {
		buffered.clear();
		const tasks = Object.fromEntries(s.tasks.map((t) => [t.id, t]));
		// After a server restart the selected task may be gone.
		const selected = get().selected;
		const keep = selected !== undefined && selected in tasks;
		set({
			connected: true,
			info: s.info,
			messages: s.messages,
			running: s.running,
			tasks,
			transcripts: {},
			selected: keep ? selected : undefined,
			notes: s.notes,
			// A restarted server starts with an empty scratchpad.
			notesSeen: Math.min(get().notesSeen, s.notes.at(-1)?.seq ?? 0),
		});
		if (keep) void loadTranscript(selected);
	});
	on("message", (m) =>
		set((s) => {
			const i = s.messages.findIndex((x) => x.id === m.id);
			const messages = i === -1 ? [...s.messages, m] : s.messages.with(i, m);
			const text = m.role === "user" && m.parts[0]?.type === "text" ? m.parts[0].text : undefined;
			const steer = text === undefined ? -1 : s.pendingSteers.indexOf(text);
			return { messages, pendingSteers: steer === -1 ? s.pendingSteers : s.pendingSteers.toSpliced(steer, 1) };
		}),
	);
	on("running", ({ running }) => set({ running }));
	on("task", (t) => set((s) => ({ tasks: { ...s.tasks, [t.id]: t } })));
	on("transcript", ({ taskId, entry }) => {
		const loaded = get().transcripts[taskId];
		if (loaded) set((s) => ({ transcripts: { ...s.transcripts, [taskId]: [...loaded, entry] } }));
		else buffered.get(taskId)?.push(entry);
	});
	on("note", ({ entry }) =>
		set((s) => ({
			notes: addNote(s.notes, entry),
			notesSeen: s.panel === "scratchpad" ? Math.max(s.notesSeen, entry.seq) : s.notesSeen,
		})),
	);
	source.onerror = () => set({ connected: false });
	return () => source.close();
}

export async function loadTranscript(id: string): Promise<void> {
	if (buffered.has(id)) return;
	buffered.set(id, []);
	try {
		const entries = await api.transcript(id);
		const same = (a: TranscriptEntry, b: TranscriptEntry) => JSON.stringify(a) === JSON.stringify(b);
		const late = (buffered.get(id) ?? []).filter((e) => !entries.slice(-50).some((x) => same(x, e)));
		set((s) => ({ transcripts: { ...s.transcripts, [id]: [...entries, ...late] } }));
	} catch (err) {
		showError(err);
	} finally {
		buffered.delete(id);
	}
}

export function selectTask(id: string | undefined): void {
	set({ selected: id, ...(id && { panel: "tasks" as const }) });
	if (id && !get().transcripts[id]) void loadTranscript(id);
}

export function showPanel(panel: "tasks" | "scratchpad"): void {
	set((s) => ({
		panel,
		selected: undefined,
		notesSeen: panel === "scratchpad" ? (s.notes.at(-1)?.seq ?? s.notesSeen) : s.notesSeen,
	}));
}

/** Posts a note to all tasks. Returns the running tasks that got it right away, or undefined on an error. */
export async function writeNote(text: string): Promise<string[] | undefined> {
	try {
		const { deliveredTo } = await api.writeNote(text);
		return deliveredTo;
	} catch (err) {
		showError(err);
		return undefined;
	}
}

/** Sends a message to the main agent; while it works, the server steers its current turn. */
export async function sendToMainAgent(text: string): Promise<void> {
	if (get().running) set((s) => ({ pendingSteers: [...s.pendingSteers, text] }));
	try {
		await api.prompt(text);
	} catch (err) {
		set((s) => ({ pendingSteers: s.pendingSteers.filter((t) => t !== text) }));
		showError(err);
	}
}

export function showError(err: unknown): void {
	set({ error: err instanceof Error ? err.message : String(err) });
}

export function clearError(): void {
	set({ error: undefined });
}
