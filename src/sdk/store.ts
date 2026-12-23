/**
 * Persistence: where subagent sessions and full results are saved, how old ones are cleaned up,
 * and how a saved session is turned back into a transcript.
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { summarizeArgs, textOf } from "../core/messages.ts";
import type { Task, TranscriptEntry } from "../core/types.ts";

/** Custom session entry type that stores task records in the main session. */
export const TASK_ENTRY_TYPE = "offload-task";
/** Custom entries in the main session holding scratchpad entries. */
export const SCRATCHPAD_ENTRY_TYPE = "offload-scratchpad-entry";

export function offloadDir(agentDir: string): string {
	return path.join(agentDir, "offload");
}

/** Saved subagent sessions of one main session. */
export function sessionDirFor(agentDir: string, parentSessionId: string): string {
	return path.join(offloadDir(agentDir), "sessions", parentSessionId.replace(/[^\w.-]/g, "_"));
}

/** Results of sessions that are not saved, for this process. */
let tempResults: string | undefined;

/**
 * Writes the full result of a run to a markdown file and returns its path.
 * `dir` is the task's session directory, or the OS temp dir when sessions are not saved.
 */
export function writeResultFile(task: Readonly<Task>, dir?: string): string {
	// Task ids start at t1 in every session: without a session's directory, keep processes apart.
	if (!dir) dir = tempResults ??= mkdtempSync(path.join(os.tmpdir(), "pi-offload-"));
	const target = path.join(dir, "results");
	mkdirSync(target, { recursive: true });
	const file = path.join(target, `${task.id}-run${task.runs}.md`);
	writeFileSync(file, `# ${task.id}: ${task.title}\n\n${task.resultText ?? ""}\n`, "utf8");
	return file;
}

/** Deletes saved session directories not modified for `days` days. Returns the removed paths. */
export async function cleanupOldSessions(agentDir: string, days: number, now = Date.now()): Promise<string[]> {
	if (!(days > 0)) return [];
	const root = path.join(offloadDir(agentDir), "sessions");
	if (!existsSync(root)) return [];
	const removed: string[] = [];
	for (const name of await readdir(root)) {
		const dir = path.join(root, name);
		try {
			const info = await stat(dir);
			if (info.isDirectory() && now - info.mtimeMs > days * 86_400_000) {
				await rm(dir, { recursive: true, force: true });
				removed.push(dir);
			}
		} catch {
			// Removed concurrently or unreadable: skip.
		}
	}
	return removed;
}

type LooseMessage = {
	role?: string;
	content?: unknown;
	toolName?: string;
	isError?: boolean;
	timestamp?: number;
};

/** Rebuilds a transcript from a saved subagent session. */
export function loadTranscript(sessionFile: string): TranscriptEntry[] {
	if (!existsSync(sessionFile)) return [];
	let entries: ReturnType<SessionManager["getEntries"]>;
	try {
		entries = SessionManager.open(sessionFile).getEntries();
	} catch {
		return [];
	}
	const out: TranscriptEntry[] = [];
	let first = true;
	for (const entry of entries) {
		if (entry.type === "custom_message" && entry.customType === "offload-scratchpad") {
			const at = Date.parse(entry.timestamp);
			for (const line of textOf(entry.content).split("\n")) {
				if (/^#\d+ /.test(line)) out.push({ kind: "note", text: line, at });
			}
			continue;
		}
		if (entry.type !== "message") continue;
		const msg = entry.message as LooseMessage;
		const at = msg.timestamp ?? Date.parse(entry.timestamp);
		if (msg.role === "user") {
			const text = textOf(msg.content);
			if (text) out.push({ kind: first ? "prompt" : "continue", text, at });
			first = false;
		} else if (msg.role === "assistant" && Array.isArray(msg.content)) {
			const text = textOf(msg.content);
			if (text) out.push({ kind: "assistant", text, at });
			for (const block of msg.content as { type?: string; name?: string; arguments?: unknown }[]) {
				if (block?.type === "toolCall" && block.name) {
					out.push({ kind: "tool", name: block.name, summary: summarizeArgs(block.arguments, block.name), at });
				}
			}
		} else if (msg.role === "toolResult") {
			out.push({
				kind: "tool_result",
				name: msg.toolName ?? "tool",
				isError: !!msg.isError,
				text: textOf(msg.content),
				at,
			});
		}
	}
	return out;
}
