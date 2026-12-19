/**
 * The web demo's reducer from pi session events to chat messages (demo/web/server/messages.ts),
 * its scratchpad helpers, and the host's scratchpad API in mock mode. The rest of the demo is
 * checked by `npm --prefix demo/web run check` and by hand.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { createHost, waitingAfter } from "../demo/web/server/host.ts";
import { ChatLog } from "../demo/web/server/messages.ts";
import type { ScratchpadEntry, ServerEvent } from "../demo/web/server/protocol.ts";
import { addNote, authorLabel, unseenCount } from "../demo/web/src/lib/notes.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ev = (e: Record<string, unknown>) => e as unknown as AgentSessionEvent;
const assistant = (content: unknown[], extra: Record<string, unknown> = {}) => ({
	role: "assistant",
	content,
	stopReason: "stop",
	...extra,
});
const stream = (log: ChatLog, message: Record<string, unknown>) => {
	log.apply(ev({ type: "message_start", message: { ...message, content: [] } }));
	log.apply(ev({ type: "message_update", message }));
	log.apply(ev({ type: "message_end", message }));
};
const user = (text: string) => ev({ type: "message_start", message: { role: "user", content: text } });

describe("demo web ChatLog", () => {
	it("folds one run into one assistant message with tool calls and their results", () => {
		const running: boolean[] = [];
		const log = new ChatLog({ onRunning: (r) => running.push(r), now: () => 1 });

		log.apply(user("fix it"));
		log.apply(ev({ type: "agent_start" }));
		stream(
			log,
			assistant([
				{ type: "thinking", thinking: "plan" },
				{ type: "thinking", thinking: "secret", redacted: true },
				{ type: "toolCall", id: "c1", name: "delegate", arguments: { title: "Fix" } },
			]),
		);
		log.apply(
			ev({
				type: "message_end",
				message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "Task t1 started." }] },
			}),
		);
		stream(log, assistant([{ type: "text", text: "On it." }]));
		log.apply(ev({ type: "agent_end", messages: [], willRetry: false }));

		expect(running).toEqual([true, false]);
		expect(log.messages).toEqual([
			{ id: "m1", role: "user", parts: [{ type: "text", text: "fix it" }], createdAt: 1 },
			{
				id: "m2",
				role: "assistant",
				status: "complete",
				createdAt: 1,
				parts: [
					{ type: "reasoning", text: "plan" },
					{
						type: "tool-call",
						toolCallId: "c1",
						toolName: "delegate",
						args: { title: "Fix" },
						result: "Task t1 started.",
						isError: false,
					},
					{ type: "text", text: "On it." },
				],
			},
		]);
	});

	it("starts a new block when a message steers the running agent", () => {
		const log = new ChatLog();
		log.apply(ev({ type: "agent_start" }));
		stream(log, assistant([{ type: "text", text: "first" }]));
		log.apply(user("actually, blue"));
		stream(log, assistant([{ type: "text", text: "blue it is" }]));

		expect(log.messages.map((m) => [m.role, m.status, m.parts[0]])).toEqual([
			["assistant", "complete", { type: "text", text: "first" }],
			["user", undefined, { type: "text", text: "actually, blue" }],
			["assistant", "running", { type: "text", text: "blue it is" }],
		]);
	});

	it("turns pi-offload results into a card that the summary follows", () => {
		const log = new ChatLog();
		log.apply(ev({ type: "agent_start" }));
		log.apply(
			ev({
				type: "message_start",
				message: {
					role: "custom",
					customType: "offload-result",
					display: true,
					content: '[offload] Task t1 "Fix" done after 3s.\n\nAll green.',
					details: { tasks: [{ id: "t1", title: "Fix", status: "done" }] },
				},
			}),
		);
		stream(log, assistant([{ type: "text", text: "t1 is done." }]));
		log.apply(ev({ type: "agent_settled", aborted: false }));

		expect(log.messages).toHaveLength(1);
		expect(log.messages[0]).toMatchObject({
			role: "assistant",
			status: "complete",
			parts: [
				{
					type: "tool-call",
					toolName: "offload_result",
					args: { tasks: [{ id: "t1", title: "Fix", status: "done" }] },
					result: '[offload] Task t1 "Fix" done after 3s.\n\nAll green.',
				},
				{ type: "text", text: "t1 is done." },
			],
		});
	});

	it("shows visible notices, hides hidden messages and marks failed or stopped turns", () => {
		const log = new ChatLog();
		const custom = (display: boolean, customType = "offload-note") =>
			ev({ type: "message_start", message: { role: "custom", customType, display, content: "note" } });

		log.apply(custom(false, "offload-scratchpad"));
		log.apply(custom(true));
		expect(log.messages).toHaveLength(1);
		expect(log.messages[0]!.parts[0]).toMatchObject({ toolName: "offload_notice", result: "note" });

		// A report of running tasks to the main agent becomes a card with its scratchpad entries.
		log.apply(
			ev({
				type: "message_start",
				message: {
					role: "custom",
					customType: "offload-scratchpad",
					display: true,
					content: "[scratchpad] A report …\n#4 t1 …",
					details: { seqs: [4, "x", 5] },
				},
			}),
		);
		expect(log.messages[1]!.parts[0]).toMatchObject({
			toolName: "offload_report",
			args: { seqs: [4, 5] },
			result: "[scratchpad] A report …\n#4 t1 …",
		});
		log.messages.splice(1);

		log.apply(user("go"));
		stream(log, assistant([], { stopReason: "error", errorMessage: "rate limited" }));
		log.apply(user("again"));
		stream(log, assistant([{ type: "text", text: "partial" }], { stopReason: "aborted" }));

		expect(log.messages.slice(2).map((m) => [m.role, m.status, m.error])).toEqual([
			["assistant", "error", "rate limited"],
			["user", undefined, undefined],
			["assistant", "cancelled", undefined],
		]);
	});
});

describe("demo web watch", () => {
	it("marks a task as waiting from its watch call until the watch returns", () => {
		const at = 0;
		const watch = { kind: "tool", name: "watch", summary: "logs/server.log /ERROR/", at } as const;
		let waiting = waitingAfter(undefined, watch);
		expect(waiting).toBe("logs/server.log /ERROR/");
		// Notes and steers that arrive meanwhile do not end it; the tool's result does.
		waiting = waitingAfter(waiting, { kind: "note", text: "#2 …", at });
		waiting = waitingAfter(waiting, { kind: "steer", text: "also WARN", at });
		expect(waiting).toBe("logs/server.log /ERROR/");
		expect(waitingAfter(waiting, { kind: "tool_result", name: "watch", isError: false, text: "1 new…", at })).toBe(
			undefined,
		);
		// Another tool starts: the task works again.
		expect(waitingAfter(waiting, { kind: "tool", name: "bash", summary: "ls", at })).toBe(undefined);
		expect(waitingAfter(undefined, { kind: "tool", name: "watch", summary: "", at })).toBe("a change");
	});
});

describe("demo web scratchpad", () => {
	const note = (seq: number, author: ScratchpadEntry["author"] = { kind: "main" }): ScratchpadEntry => ({
		seq,
		at: seq,
		author,
		text: `note ${seq}`,
	});

	it("keeps entries sorted without duplicates, labels authors and counts unseen entries", () => {
		let notes = addNote([], note(2));
		notes = addNote(notes, note(1, { kind: "user" }));
		notes = addNote(notes, note(2));
		notes = addNote(notes, note(3, { kind: "task", id: "t1", title: "API" }));
		expect(notes.map((n) => n.seq)).toEqual([1, 2, 3]);
		expect(notes.map((n) => authorLabel(n.author))).toEqual(["you", "main agent", 't1 "API"']);
		// The user's own entries never count as new.
		expect(unseenCount(notes, 0)).toBe(2);
		expect(unseenCount(notes, 2)).toBe(1);
	});

	it("posts notes as the user, sends them to browsers and includes them in the snapshot", async () => {
		const saved = process.env.PI_OFFLOAD_DEMO_FAUX;
		process.env.PI_OFFLOAD_DEMO_FAUX = "1";
		const host = await createHost(repoRoot);
		try {
			const events: ServerEvent[] = [];
			host.subscribe((e) => events.push(e));
			expect(host.writeNote("Use tabs", "style")).toEqual({ seq: 1, deliveredTo: [] });
			expect(() => host.writeNote("x".repeat(2001))).toThrow(/2000/);
			expect(events).toEqual([
				{
					type: "note",
					data: {
						entry: { seq: 1, at: expect.any(Number), author: { kind: "user" }, text: "Use tabs", topic: "style" },
						deliveredTo: [],
					},
				},
			]);
			expect(host.snapshot().notes.map((n) => n.text)).toEqual(["Use tabs"]);
		} finally {
			await host.shutdown();
			if (saved === undefined) delete process.env.PI_OFFLOAD_DEMO_FAUX;
			else process.env.PI_OFFLOAD_DEMO_FAUX = saved;
		}
	});
});
