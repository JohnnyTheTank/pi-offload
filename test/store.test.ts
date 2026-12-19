import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupOldSessions, loadTranscript, sessionDirFor, writeResultFile } from "../src/core/store.ts";
import type { Task } from "../src/core/types.ts";

describe("store", () => {
	let dir: string;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-offload-store-"));
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it("puts session files under the agent dir, per main session", () => {
		expect(sessionDirFor(dir, "abc/../x")).toBe(path.join(dir, "offload", "sessions", "abc_.._x"));
	});

	it("writes result files", () => {
		const file = writeResultFile({ id: "t3", title: "T", runs: 2, resultText: "long" } as Task, dir);
		expect(path.basename(file)).toBe("t3-run2.md");
		expect(fs.readFileSync(file, "utf8")).toContain("long");
	});

	it("removes session folders older than the retention period", async () => {
		const root = path.join(dir, "offload", "sessions");
		fs.mkdirSync(path.join(root, "old"), { recursive: true });
		fs.mkdirSync(path.join(root, "new"), { recursive: true });
		const old = Date.now() / 1000 - 40 * 86_400;
		fs.utimesSync(path.join(root, "old"), old, old);
		const removed = await cleanupOldSessions(dir, 30);
		expect(removed.map((p) => path.basename(p))).toEqual(["old"]);
		expect(await cleanupOldSessions(dir, 0)).toEqual([]);
	});

	it("rebuilds a transcript from a saved session", () => {
		const sm = SessionManager.create(dir, path.join(dir, "s"));
		const t = Date.now();
		sm.appendMessage({ role: "user", content: "first task", timestamp: t });
		sm.appendMessage({
			role: "assistant",
			content: [
				{ type: "text", text: "looking" },
				{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
			],
			provider: "p",
			model: "m",
			api: "faux",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: t,
		} as never);
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "c1",
			toolName: "read",
			content: [{ type: "text", text: "contents" }],
			isError: false,
			timestamp: t,
		} as never);
		sm.appendMessage({ role: "user", content: "and more", timestamp: t });
		const file = sm.getSessionFile()!;
		const transcript = loadTranscript(file);
		expect(transcript.map((e) => e.kind)).toEqual(["prompt", "assistant", "tool", "tool_result", "continue"]);
		expect(transcript[2]).toMatchObject({ name: "read", summary: "a.ts" });
		expect(loadTranscript(path.join(dir, "missing.jsonl"))).toEqual([]);
	});
});
