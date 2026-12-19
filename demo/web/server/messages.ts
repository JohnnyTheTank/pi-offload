/**
 * Turns a pi session's events into chat messages for the browser.
 *
 * One run of the main agent can contain several assistant messages (one per model call) with
 * tool calls in between. They become one chat message, so the browser shows a turn as one
 * block. A user message that arrives during a run (steering) or a pi-offload result starts a
 * new block. pi-offload's result messages become a synthetic `offload_result` tool call.
 */
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { type ChatMessage, type ChatPart, NOTICE_TOOL, REPORT_TOOL, RESULT_TOOL } from "./protocol.ts";

/** pi-offload's custom message types (see src/tui/renderers.ts). */
const RESULT_MESSAGE = "offload-result";
const SCRATCHPAD_MESSAGE = "offload-scratchpad";

type Content = string | readonly { type: string; text?: string; thinking?: string; [key: string]: unknown }[];

export interface ChatLogOptions {
	/** A message was added or changed. */
	onMessage?: (message: ChatMessage) => void;
	/** The main agent started or finished a run. */
	onRunning?: (running: boolean) => void;
	now?: () => number;
}

export class ChatLog {
	readonly messages: ChatMessage[] = [];
	running = false;
	/** The assistant message the current run writes to, and its part count before the model call now streaming. */
	private current?: { message: ChatMessage; base: number };
	private seq = 0;

	constructor(private readonly options: ChatLogOptions = {}) {}

	apply(event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
				this.setRunning(true);
				return;
			case "agent_end":
				if (event.willRetry) return;
				this.finish();
				this.setRunning(false);
				return;
			case "agent_settled":
				this.finish();
				this.setRunning(false);
				return;
			case "message_start":
			case "message_update":
			case "message_end":
				this.onMessage(event.type, event.message as unknown as { role: string } & Record<string, unknown>);
				return;
		}
	}

	private onMessage(
		type: "message_start" | "message_update" | "message_end",
		m: { role: string } & Record<string, unknown>,
	) {
		switch (m.role) {
			case "user":
				if (type !== "message_start") return;
				this.close();
				this.push({ role: "user", parts: textParts(m.content as Content) });
				return;
			case "assistant": {
				if (type === "message_start" || !this.current) {
					const message = this.current?.message ?? this.push({ role: "assistant", parts: [], status: "running" });
					this.current = { message, base: message.parts.length };
				}
				const { message, base } = this.current;
				message.parts = [...message.parts.slice(0, base), ...assistantParts(m.content as Content)];
				if (type === "message_end") {
					if (m.stopReason === "error") {
						message.status = "error";
						message.error = typeof m.errorMessage === "string" ? m.errorMessage : "The model call failed.";
					} else if (m.stopReason === "aborted") {
						message.status = "cancelled";
					}
				}
				this.changed(message);
				return;
			}
			case "toolResult": {
				if (type !== "message_end") return;
				const part = this.findToolCall(m.toolCallId as string);
				if (!part) return;
				part.part.result = textOf(m.content as Content);
				part.part.isError = m.isError === true;
				this.changed(part.message);
				return;
			}
			case "custom": {
				if (type !== "message_start" || m.display !== true) return;
				const text = textOf(m.content as Content);
				if (m.customType === RESULT_MESSAGE) {
					// The result opens the block the main agent's summary goes into.
					this.close();
					const message = this.push({
						role: "assistant",
						parts: [resultPart(this.seq, (m.details as Record<string, unknown>) ?? {}, text)],
						status: this.running ? "running" : "complete",
					});
					if (this.running) this.current = { message, base: message.parts.length };
					return;
				}
				const details = (m.details as Record<string, unknown> | undefined) ?? {};
				const notice: ChatPart =
					m.customType === SCRATCHPAD_MESSAGE
						? {
								// Reports from running tasks: a card that shows the scratchpad entries.
								type: "tool-call",
								toolCallId: `report-${this.seq + 1}`,
								toolName: REPORT_TOOL,
								args: { seqs: Array.isArray(details.seqs) ? details.seqs.filter((n) => typeof n === "number") : [] },
								result: text,
							}
						: {
								type: "tool-call",
								toolCallId: `notice-${this.seq + 1}`,
								toolName: NOTICE_TOOL,
								args: { customType: m.customType },
								result: text,
							};
				if (this.current) {
					this.current.message.parts.push(notice);
					this.current.base++;
					this.changed(this.current.message);
				} else this.push({ role: "assistant", parts: [notice], status: "complete" });
				return;
			}
		}
	}

	private push(fields: Omit<ChatMessage, "id" | "createdAt">): ChatMessage {
		const message: ChatMessage = { id: `m${++this.seq}`, createdAt: this.options.now?.() ?? Date.now(), ...fields };
		this.messages.push(message);
		this.changed(message);
		return message;
	}

	/** Ends the current block; the run may go on in a new one. */
	private close(): void {
		const message = this.current?.message;
		this.current = undefined;
		if (message?.status === "running") {
			message.status = "complete";
			this.changed(message);
		}
	}

	/** End of a run: every block still marked running is complete. */
	private finish(): void {
		this.close();
		for (const message of this.messages) {
			if (message.status !== "running") continue;
			message.status = "complete";
			this.changed(message);
		}
	}

	private findToolCall(id: string) {
		for (let i = this.messages.length - 1; i >= 0; i--) {
			const message = this.messages[i]!;
			for (const part of message.parts) {
				if (part.type === "tool-call" && part.toolCallId === id) return { message, part };
			}
		}
		return undefined;
	}

	private setRunning(running: boolean): void {
		if (this.running === running) return;
		this.running = running;
		this.options.onRunning?.(running);
	}

	private changed(message: ChatMessage): void {
		this.options.onMessage?.(message);
	}
}

function resultPart(seq: number, details: Record<string, unknown>, text: string): ChatPart {
	return {
		type: "tool-call",
		toolCallId: `result-${seq + 1}`,
		toolName: RESULT_TOOL,
		args: { tasks: Array.isArray(details.tasks) ? details.tasks : [] },
		result: text,
	};
}

function assistantParts(content: Content): ChatPart[] {
	if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
	const parts: ChatPart[] = [];
	for (const block of content) {
		if (block.type === "text" && block.text) parts.push({ type: "text", text: block.text });
		else if (block.type === "thinking" && block.thinking && !block.redacted)
			parts.push({ type: "reasoning", text: block.thinking });
		else if (block.type === "toolCall")
			parts.push({
				type: "tool-call",
				toolCallId: String(block.id),
				toolName: String(block.name),
				args: (block.arguments as Record<string, unknown>) ?? {},
			});
	}
	return parts;
}

function textParts(content: Content): ChatPart[] {
	const text = textOf(content);
	return text ? [{ type: "text", text }] : [];
}

function textOf(content: Content): string {
	if (typeof content === "string") return content;
	return content
		.filter((b) => b.type === "text")
		.map((b) => b.text ?? "")
		.join("");
}
