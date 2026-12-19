/**
 * The web demo's reducer from pi session events to chat messages (demo/web/server/messages.ts).
 * The rest of the demo is checked by `npm --prefix demo/web run check` and by hand.
 */
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { ChatLog } from "../demo/web/server/messages.ts";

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
