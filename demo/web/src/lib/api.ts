import type { NoteWritten, TaskView, TranscriptEntry } from "../../server/protocol.ts";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
	const res = await fetch(path, init);
	const data = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error((data as { error?: string }).error ?? `${res.status} ${res.statusText}`);
	return data as T;
}

const post = <T>(path: string, body: unknown = {}) =>
	request<T>(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export const api = {
	/** Talk to the main agent. While it works, the server sends the text as a steer. */
	prompt: (text: string) => post<{ ok: true }>("/api/prompt", { text }),
	abort: () => post<{ ok: true }>("/api/abort"),
	transcript: (id: string) => request<TranscriptEntry[]>(`/api/tasks/${encodeURIComponent(id)}/transcript`),
	/** Redirects a running task, or continues a finished one. */
	steer: (id: string, text: string) => post<TaskView>(`/api/tasks/${encodeURIComponent(id)}/steer`, { text }),
	cancel: (id: string) => post<TaskView>(`/api/tasks/${encodeURIComponent(id)}/cancel`),
	/** Posts a note as the user to the scratchpad the tasks share. */
	writeNote: (text: string, topic?: string) => post<NoteWritten>("/api/scratchpad", { text, topic }),
};
