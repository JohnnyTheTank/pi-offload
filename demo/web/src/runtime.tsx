/**
 * assistant-ui runtime for the main agent. The server owns the conversation, so this is an
 * external store: messages come from the event stream, and sending only posts the text.
 *
 * A request/response runtime would not fit: the main agent also starts turns by itself, when a
 * background result arrives. And the composer stays usable while it works: a message sent
 * then steers the current turn (pi's `streamingBehavior: "steer"`).
 */
import {
	type AppendMessage,
	AssistantRuntimeProvider,
	AuiConfig,
	type ExternalThreadQueueAdapter,
	type ThreadMessageLike,
	Tools,
	useExternalStoreRuntime,
} from "@assistant-ui/react";
import { type ReactNode, useEffect, useMemo } from "react";
import { toolkit } from "@/components/offload/tool-cards";
import { api } from "@/lib/api";
import { connect, sendToMainAgent, showError, useStore } from "@/store";
import type { ChatMessage } from "../server/protocol.ts";

const SUGGESTIONS = [
	{
		title: "Fix the failing tests",
		label: "the main agent delegates and stays free",
		prompt: "Fix the failing tests in this project. Do not change the tests.",
	},
	{
		title: "What is the status of the tasks?",
		label: "the main agent calls task_status",
		prompt: "What is the status of the background tasks?",
	},
	{ title: "Ask a quick question", label: "answered while tasks run", prompt: "What does topWords do?" },
];

const NO_SUGGESTIONS: typeof SUGGESTIONS = [];
const NO_ITEMS: ExternalThreadQueueAdapter["items"] = [];

/**
 * pi queues a message itself while the main agent works, so nothing waits in the browser:
 * both lanes send at once and the queue stays empty.
 */
const sendNow = (message: AppendMessage) => void sendToMainAgent(textOf(message));
const queue: ExternalThreadQueueAdapter = {
	items: NO_ITEMS,
	steerItems: NO_ITEMS,
	enqueue: sendNow,
	steer: sendNow,
	move: () => {},
	edit: () => {},
	remove: () => {},
};

export function OffloadRuntimeProvider({ children }: { children: ReactNode }) {
	const messages = useStore((s) => s.messages);
	const running = useStore((s) => s.running);
	const connected = useStore((s) => s.connected);
	useEffect(() => connect(), []);

	const runtime = useExternalStoreRuntime<ChatMessage>({
		messages,
		convertMessage,
		isRunning: running,
		isDisabled: !connected,
		// Starters for an empty chat only; otherwise the thread repeats them as follow-ups.
		suggestions: messages.length ? NO_SUGGESTIONS : SUGGESTIONS,
		queue,
		onNew: async (message) => sendToMainAgent(textOf(message)),
		onCancel: async () => {
			await api.abort().catch(showError);
		},
	});
	const config = useMemo(() => AuiConfig({ tools: Tools({ toolkit }) }), []);

	return (
		<AssistantRuntimeProvider runtime={runtime} config={config}>
			{children}
		</AssistantRuntimeProvider>
	);
}

function convertMessage(m: ChatMessage): ThreadMessageLike {
	return {
		id: m.id,
		role: m.role,
		createdAt: new Date(m.createdAt),
		content: m.parts.map((p) => {
			if (p.type !== "tool-call") return p;
			return {
				type: "tool-call" as const,
				toolCallId: p.toolCallId,
				toolName: p.toolName,
				args: p.args as never,
				argsText: JSON.stringify(p.args),
				result: p.result,
				isError: p.isError,
			};
		}),
		...(m.role === "assistant" && { status: statusOf(m) }),
	};
}

function statusOf(m: ChatMessage): ThreadMessageLike["status"] {
	switch (m.status) {
		case "running":
			return { type: "running" };
		case "cancelled":
			return { type: "incomplete", reason: "cancelled" };
		case "error":
			return { type: "incomplete", reason: "error", error: m.error };
		default:
			return { type: "complete", reason: "stop" };
	}
}

function textOf(message: AppendMessage): string {
	return message.content
		.filter((p) => p.type === "text")
		.map((p) => p.text)
		.join("\n")
		.trim();
}
