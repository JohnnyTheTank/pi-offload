// A session of a test Pi with Offload in it. The agent's and the subagents' model is the test provider's: a test says
// what each of them answers.

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import {
	builtInPlugin,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import {
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type Message,
} from "@earendil-works/pi-roam/v1/worker";

export { context };

/**
 * The plugin in a folder of its own, as installed: the built-in plugins the tests load lie in this repository's
 * `node_modules`, and plugins never lie inside one another.
 */
export const ROOT = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), "offload-roam-"))), "offload");
const repository = fileURLToPath(new URL("../", import.meta.url));
for (const part of ["src", "plugin.json", "package.json"])
	cpSync(path.join(repository, part), path.join(ROOT, part), { recursive: true });
after(() => rmSync(path.dirname(ROOT), { recursive: true, force: true }));

/** An answer with text. */
export const say = (text: string) => fauxAssistantMessage([fauxText(text)]);
/** An answer that calls tools. */
export const use = (...calls: readonly [name: string, args: object][]) =>
	fauxAssistantMessage(
		calls.map(([name, args]) => fauxToolCall(name, args as never)),
		{ stopReason: "toolUse" },
	);

export type Opened = { readonly server: TestServer; readonly h: TestHarness; readonly folder: string };

/** Opens a session in a folder of its own, a git repository with `git`. It is closed with the test. */
export async function open(t: TestContext, { git = false } = {}): Promise<Opened> {
	const server = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	t.after(() => server.close(context));
	const machine = await server.host.root(
		async (ctx) =>
			until(
				(await ctx.get(OneThing, { kind: ThisDevice.name })).thing,
				(id) => id !== "",
				within("the machine", ctx),
			),
		context,
	);
	const folder = path.join(realpathSync(server.home), "project");
	mkdirSync(folder);
	if (git) {
		writeFileSync(path.join(folder, "a.txt"), "one\n");
		const run = (...args: string[]) => execFileSync("git", args, { cwd: folder, stdio: "pipe" });
		run("init", "-q", "-b", "main");
		run("add", ".");
		run("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "first");
	}
	const h = await testHarness(
		server,
		{
			plugins: [ROOT, builtInPlugin("environments"), builtInPlugin("tools")],
			settings: "agent thing",
			location: { machine, folder },
		} as never,
		context,
	);
	t.after(() => h.close(context));
	return { server, h, folder };
}

/** What a model is asked: who asks, and the conversation as text. */
export type Asked = {
	readonly who: "main" | "task";
	readonly text: string;
	/** What came after the last answer. */
	readonly last: string;
	readonly tools: readonly string[];
	readonly prompt: string;
	readonly model: string;
};
type Answer = (asked: Asked) => ReturnType<typeof say> | Promise<ReturnType<typeof say>>;

const textOf = (message: { readonly role: string; readonly content?: unknown }) => {
	const { content } = message;
	if (typeof content === "string") return content;
	const parts = (Array.isArray(content) ? content : []) as readonly { type: string; text?: string }[];
	return parts.map((part) => part.text ?? "").join("\n");
};

/** Lets `main` and `task` answer every request, and returns the requests as they come. */
export function play(h: TestHarness, answers: { readonly main: Answer; readonly task: Answer }): readonly Asked[] {
	const all: Asked[] = [];
	const step = async (
		request: { messages: readonly Message[] },
		_options: unknown,
		_state: unknown,
		model: { id: string },
	) => {
		const messages = request.messages.filter((m) => m.role !== "system");
		const answered = messages.findLastIndex((m) => m.role === "assistant");
		const prompt = getCurrentSystemPrompt([...request.messages]) ?? "";
		const asked: Asked = {
			who: prompt.includes("<offload-subagent>") ? "task" : "main",
			text: messages.map(textOf).join("\n"),
			last: messages
				.slice(answered + 1)
				.map(textOf)
				.join("\n"),
			tools: getCurrentTools([...request.messages]).map((tool) => tool.name),
			prompt,
			model: model.id,
		};
		all.push(asked);
		return answers[asked.who](asked);
	};
	h.respond(Array.from({ length: 200 }, () => step as never));
	return all;
}

/** Waits until `done` holds. */
export async function waitFor(done: () => boolean | Promise<boolean>, what: string): Promise<void> {
	const end = Date.now() + 30_000;
	while (!(await done())) {
		if (Date.now() > end) throw new Error(`waited too long for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}
