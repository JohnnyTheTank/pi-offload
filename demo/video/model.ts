/**
 * The scripted models of the demo recording, as a pi extension. The words are scripted; everything
 * else is real: pi's TUI, pi-offload, the subagent sessions, their tool calls and the test runs.
 */
import {
	type AssistantMessage,
	type FauxContentBlock,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const STEP_MS = 2300;

interface Message {
	role: string;
	content?: unknown;
	toolName?: string;
}

export default function (pi: ExtensionAPI) {
	const faux = fauxProvider({
		provider: "scripted",
		models: [
			{ id: "main", name: "Scripted main agent", contextWindow: 200_000 },
			{ id: "worker", name: "Scripted subagent", contextWindow: 200_000 },
		],
		tokensPerSecond: 90,
	});
	const respond: FauxResponseFactory = (context, _options, _state, model) => {
		const messages = context.messages as unknown as Message[];
		return model.id === "main" ? mainAgent(messages) : subagent(messages);
	};
	faux.setResponses(Array.from({ length: 1000 }, () => respond));
	pi.registerProvider(faux.provider);
}

// --- main agent --------------------------------------------------------------------

function mainAgent(messages: Message[]): AssistantMessage {
	const last = messages.findLast(
		(m) => (m.role === "user" || m.role === "toolResult") && !textOf(m).startsWith("[offload] For your information"),
	);
	const text = textOf(last);
	if (last?.role === "toolResult") {
		return fauxAssistantMessage(
			"Both run in the background: **t1** fixes the tests, **t2** checks the README. Go on, I'm free.",
		);
	}
	if (text.includes("[offload] Task")) {
		const parts: string[] = [];
		if (/\[offload\] Task t2/.test(text))
			parts.push("**t2** is done: the README describes none of the four exported functions.");
		if (/\[offload\] Task t1/.test(text))
			parts.push(
				"**t1** is done: all four functions in `src/textstats.js` had a bug, the exported names are unchanged, and `npm test` passes. pi-offload ran it to check.",
			);
		return fauxAssistantMessage(parts.join("\n\n"));
	}
	if (/fix/i.test(text)) {
		return fauxAssistantMessage([
			fauxToolCall("delegate", {
				title: "Fix the failing tests",
				task: "Make `npm test` pass by fixing src/textstats.js. Do not change the tests.",
				agent: "worker",
				verify: "npm test",
			}),
			fauxToolCall("delegate", {
				title: "Compare README and code",
				task: "List every exported function of src/textstats.js that README.md does not describe. Change nothing.",
				agent: "scout",
			}),
		]);
	}
	return fauxAssistantMessage(
		"Words with the same count stay in the order they first appear in: `sort` is stable, and `topWords` compares only the counts.",
	);
}

// --- subagents ---------------------------------------------------------------------

const FIXED = `// Small text statistics library.

/** The words of a text, without surrounding whitespace. */
const wordsOf = (text) => text.trim().split(/\\s+/).filter(Boolean);

/** Number of words in a text. */
export function wordCount(text) {
	return wordsOf(text).length;
}

/** Number of sentences (ending in . ! or ?). */
export function sentenceCount(text) {
	return (text.match(/[.!?]+/g) || []).length;
}

/** The n most frequent words, lowercase, as [word, count] pairs. */
export function topWords(text, n = 3) {
	const counts = {};
	for (const word of text.toLowerCase().match(/[\\p{L}\\p{N}']+/gu) || []) {
		counts[word] = (counts[word] || 0) + 1;
	}
	return Object.entries(counts)
		.sort((a, b) => b[1] - a[1])
		.slice(0, n);
}

/** Average word length, rounded to one decimal. */
export function averageWordLength(text) {
	const words = wordsOf(text);
	if (!words.length) return 0;
	const total = words.reduce((sum, w) => sum + w.length, 0);
	return Math.round((total / words.length) * 10) / 10;
}
`;

type Step = FauxContentBlock[];

const WORKER: Step[] = [
	[fauxText("I'll run the tests first."), fauxToolCall("bash", { command: "npm test" })],
	[fauxText("Four failures, all in one file."), fauxToolCall("read", { path: "src/textstats.js" })],
	[fauxToolCall("read", { path: "test/textstats.test.js" })],
	[
		fauxText("Each function mishandles an edge case."),
		fauxToolCall("write", { path: "src/textstats.js", content: FIXED }),
	],
	[fauxToolCall("bash", { command: "npm test" })],
	[
		fauxText(
			"**Implemented:** all four functions handle empty text, repeated whitespace and punctuation.\n\n**Changed files:** src/textstats.js\n\n**Validation:** `npm test` passes, 4 of 4.",
		),
	],
];

const SCOUT: Step[] = [
	[fauxToolCall("read", { path: "README.md" })],
	[fauxToolCall("grep", { pattern: "export function", path: "src" })],
	[fauxToolCall("read", { path: "src/textstats.js" })],
	[fauxToolCall("read", { path: "package.json" })],
	[
		fauxText(
			"README.md describes none of the exported functions: `wordCount`, `sentenceCount`, `topWords`, `averageWordLength`.",
		),
	],
];

async function subagent(messages: Message[]): Promise<AssistantMessage> {
	await new Promise((resolve) => setTimeout(resolve, STEP_MS));
	const script = messages.some((m) => m.role === "user" && textOf(m).includes("npm test")) ? WORKER : SCOUT;
	const done = messages.filter((m) => m.role === "assistant").length;
	const step = script[Math.min(done, script.length - 1)]!;
	// A message from the user arrived since the last step: say so, then go on.
	const steered = done > 0 && messages.at(-1)?.role === "user";
	return fauxAssistantMessage(
		steered
			? [fauxText("Understood, the exported names stay as they are."), ...step.filter((b) => b.type !== "text")]
			: step,
	);
}

function textOf(message?: Message): string {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b?.type === "text")
		.map((b) => String(b.text))
		.join("\n");
}
