/**
 * Mock mode: pi-ai's faux provider plays the main agent and the subagents with a script, so the
 * demo runs without an API key and costs nothing. The tools still run for real, so the
 * subagents only call `read` on files of the playground.
 *
 * Main agent ("demo/dispatcher"):
 * - "fix", "test" or "bug" → delegates two tasks (general and scout).
 * - "status", "progress" or "tasks" → calls `task_status`, then reports it.
 * - a pi-offload result → summarizes it.
 * - anything else → a direct answer, also while tasks run.
 *
 * Subagents ("demo/worker"): read a few files with pauses, so there is time to steer or cancel,
 * acknowledge each steer, and finish with a report that mentions the steers.
 */
import {
	type AssistantMessage,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxThinking,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export const MOCK_PROVIDER = "demo";
export const MOCK_MAIN = "dispatcher";
export const MOCK_WORKER = "worker";

/** Pause per subagent step. `PI_OFFLOAD_DEMO_STEP_MS` changes it (e.g. 0 for tests). */
const STEP_MS = Number(process.env.PI_OFFLOAD_DEMO_STEP_MS ?? 4000);

interface LooseMessage {
	role: string;
	content?: unknown;
	toolName?: string;
}

/** Registers the faux provider and returns its two models. */
export function registerMockModels(runtime: ModelRuntime) {
	const faux = fauxProvider({
		provider: MOCK_PROVIDER,
		models: [
			{ id: MOCK_MAIN, name: "Scripted dispatcher" },
			{ id: MOCK_WORKER, name: "Scripted worker", reasoning: true },
		],
		tokensPerSecond: 120,
	});
	const script: FauxResponseFactory = (context, options, _state, model) => {
		const messages = context.messages as unknown as LooseMessage[];
		return model.id === MOCK_WORKER ? worker(messages, options?.signal) : dispatcher(messages);
	};
	// Each call takes the next response; the same factory serves all of them.
	faux.setResponses(Array.from({ length: 10_000 }, () => script));
	runtime.registerNativeProvider(faux.provider);
	return {
		main: faux.getModel(MOCK_MAIN)!,
		worker: `${MOCK_PROVIDER}/${MOCK_WORKER}:low`,
	};
}

// --- main agent --------------------------------------------------------------------

const PLAYGROUND_TASKS: Record<string, string>[] = [
	{
		title: "Fix the failing tests",
		task: "Make the tests in test/textstats.test.js pass by fixing src/textstats.js. Do not change the tests. Report what was wrong and what you changed.",
	},
	{
		title: "Map the textstats module",
		agent: "scout",
		task: "Explain how src/textstats.js is organised: each exported function, what it returns, and which tests cover it. Change nothing.",
	},
];

function dispatcher(messages: LooseMessage[]): AssistantMessage {
	const last = lastRelevant(messages);
	const text = textOf(last?.content);

	if (last?.role === "toolResult") {
		if (last.toolName === "task_status")
			return fauxAssistantMessage(`Here is where things stand:\n\n\`\`\`\n${text.trim()}\n\`\`\``);
		if (last.toolName === "delegate") {
			// pi calls the model once, after the results of all delegate calls.
			return fauxAssistantMessage(
				"I handed this to two background tasks: one fixes the tests, a scout maps the module. " +
					"I'll summarize their results when they arrive.\n\nAsk me anything meanwhile, or open a task on the right to watch it, steer it or cancel it.",
			);
		}
		return fauxAssistantMessage("Done.");
	}

	if (text.startsWith("[offload] Task") || text.includes("\n[offload] Task")) {
		const finished = [...text.matchAll(/\[offload\] Task (t\d+) "([^"]+)" (\w+)/g)].map(
			([, id, title, status]) => `**${id}** “${title}” ${status}`,
		);
		const body = text
			.split("\n")
			.slice(1)
			.filter((l) => l.trim() && !l.startsWith("#"));
		const excerpt = body.length ? `\n\n> ${body.slice(0, 2).join("\n> ")}` : "";
		return fauxAssistantMessage([
			fauxThinking("A background result arrived. Summarize it for the user in a few lines."),
			fauxText(`Update from the background: ${finished.join(", ") || "a task finished"}.${excerpt}`),
		]);
	}

	const lower = text.toLowerCase();
	if (/\b(fix|tests?|bugs?)\b/.test(lower)) {
		return fauxAssistantMessage(PLAYGROUND_TASKS.map((t) => fauxToolCall("delegate", t)));
	}
	if (/\b(status|progress|tasks?)\b/.test(lower)) {
		return fauxAssistantMessage(fauxToolCall("task_status", {}));
	}
	return fauxAssistantMessage(
		"(mock) I answer right away, even while background tasks run, because they do not block me. " +
			"This scripted model knows a few moves: ask me to **fix the tests**, ask for the **status**, " +
			"or steer a task from the panel on the right.",
	);
}

// --- subagents ---------------------------------------------------------------------

const FILES = ["package.json", "src/textstats.js", "test/textstats.test.js"];

async function worker(all: LooseMessage[], signal?: AbortSignal): Promise<AssistantMessage> {
	await sleep(STEP_MS, signal);
	// pi-offload's scratchpad digests reach the model as user messages; they are not instructions.
	const messages = all.filter((m) => !(m.role === "user" && /^\[(scratchpad|offload)\]/.test(textOf(m.content))));
	const userMessages = messages.filter((m) => m.role === "user").map((m) => textOf(m.content));
	const lastUser = messages.findLastIndex((m) => m.role === "user");
	const stepsSinceUser = messages.slice(lastUser + 1).filter((m) => m.role === "assistant").length;
	const isFirstRun = userMessages.length <= 1 || !messages.slice(0, lastUser).some((m) => m.role === "assistant");
	// pi-offload adds a reminder to steers; quote only the user's words.
	const later = userMessages.slice(1).map((t) => t.replace(/\s*\(Instruction added while you work[\s\S]*$/, ""));

	if (isFirstRun) {
		const file = FILES[stepsSinceUser];
		if (file) {
			const intro = stepsSinceUser === 0 ? [fauxText("I'll start by reading the project files.")] : [];
			return fauxAssistantMessage([...intro, fauxToolCall("read", { path: file })]);
		}
		return report(later);
	}
	// A steer or a continuation: acknowledge it, look once more, then report.
	if (stepsSinceUser === 0) {
		return fauxAssistantMessage([
			fauxText(`Noted: “${oneLine(later.at(-1) ?? "")}”. Checking the code again with that in mind.`),
			fauxToolCall("read", { path: "src/textstats.js" }),
		]);
	}
	return report(later);
}

function report(steers: string[]): AssistantMessage {
	const lines = [
		"## Report (mock)",
		"",
		"I read `package.json`, `src/textstats.js` and `test/textstats.test.js`.",
		"",
		"- The scripted worker changes no files, so nothing needs reviewing.",
		"- A real model would fix the functions here and run `npm test`.",
	];
	if (steers.length) lines.push("", "Messages I received while working:", ...steers.map((s) => `- “${oneLine(s)}”`));
	return fauxAssistantMessage(lines.join("\n"));
}

// --- helpers -------------------------------------------------------------------------

/** The last user or tool message, skipping pi-offload's "for your information" notes. */
function lastRelevant(messages: LooseMessage[]): LooseMessage | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.role !== "user" && m.role !== "toolResult") continue;
		if (textOf(m.content).startsWith("[offload] For your information")) continue;
		return m;
	}
	return undefined;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b?.type === "text")
		.map((b) => String(b.text))
		.join("\n");
}

function oneLine(text: string, max = 120): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new Error("aborted"));
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(new Error("aborted"));
			},
			{ once: true },
		);
	});
}
