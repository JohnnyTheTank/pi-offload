/** A pi-durable harness with scripted models and pi-offload in it. */
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import * as durable from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { onTestFinished } from "vitest";
import { textOf } from "../../src/core/messages.ts";
import type { Task } from "../../src/core/types.ts";
import { createDurableOffload, type DurableOffloadOptions } from "../../src/durable/index.ts";

export { ctx, fauxAssistantMessage as say, fauxText, fauxToolCall };

/** A model step that calls tools. */
export const use = (...calls: [name: string, args: durable.JsonObject][]) =>
	fauxAssistantMessage(
		calls.map(([name, args]) => fauxToolCall(name, args)),
		{ stopReason: "toolUse" },
	);

type Request = { text: string; system: string; tools: string[]; signal?: AbortSignal };
/** Answers a request, or not: then the next script is asked. */
export type Script = (
	request: Request,
) => ReturnType<typeof fauxAssistantMessage> | undefined | Promise<ReturnType<typeof fauxAssistantMessage> | undefined>;

export interface Setup extends DurableOffloadOptions {
	cwd: string;
	storage?: durable.Storage;
	/** Who answers: the main agent's script, and the subagents'. */
	main?: Script;
	child?: Script;
	extensions?: durable.Extension[];
}

/** Everything a request's context holds, as text. */
const contextText = (messages: readonly { role: string; content: unknown }[]) =>
	messages
		.filter((m) => m.role !== "system")
		.map((m) => `<${m.role}> ${textOf(m.content)}`)
		.join("\n");

export async function openHarness(setup: Setup) {
	const requests: (Request & { who: "main" | "child" })[] = [];
	const faux = fauxProvider({ models: [{ id: "main" }, { id: "fast" }] });
	const answer: FauxResponseStep = async (context, options) => {
		const tools = getCurrentTools(context.messages).map((t) => t.name);
		const who = tools.includes("delegate") ? "main" : "child";
		const request = {
			text: contextText(context.messages),
			system: getCurrentSystemPrompt(context.messages),
			tools,
			signal: options?.signal,
		};
		requests.push({ ...request, who });
		return (await (who === "main" ? setup.main : setup.child)?.(request)) ?? fauxAssistantMessage("ok");
	};
	faux.setResponses(Array.from({ length: 500 }, () => answer));
	const models = createModels();
	models.setProvider(faux.provider);

	const { cwd, storage = new MemoryStorage(), extensions = [] } = setup;
	const offload = createDurableOffload(
		{ durable, withAbortSignal },
		{ ...setup, timing: { pollMs: 20, busyMs: 50, watchedMs: 50, ...setup.timing } },
	);
	const registry = durable.createRegistry();
	for (const extension of [createCodingTools() as durable.Extension, ...extensions, ...offload.extensions])
		registry.install(extension);
	const reports: string[] = [];
	const harness = await durable.Harness.open(
		storage,
		{
			models,
			registry,
			env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? cwd }),
			onReport: (r) => reports.push(`${r.kind}: ${r.error instanceof Error ? r.error.stack : String(r.error)}`),
		},
		ctx,
	);
	const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "main" }, cwd } });
	harness.resume();
	let closed = false;
	const close = async () => {
		if (closed) return;
		closed = true;
		await harness.close(ctx);
	};
	onTestFinished(close);
	const tasks = offload.tasks(harness, root.id, models);

	const h = {
		harness,
		root,
		offload,
		tasks,
		requests,
		reports,
		models,
		close,
		/** Sends the user's message and waits for the answer. */
		async ask(text: string) {
			const s = await root.submit({ type: "input", content: text }, ctx);
			await s.wait(ctx);
		},
		async start(input: { title?: string; task: string } & Record<string, unknown>) {
			return tasks.start({ title: "work", ...input }, { model: { provider: "faux", modelId: "main" }, cwd }, ctx);
		},
		/** The messages of the main conversation. */
		async mainTexts(): Promise<string[]> {
			const { items } = await root.entries({}, 200, undefined, ctx);
			return items.flatMap((e) => (e.model ?? []).map((m) => textOf(m.content)));
		},
		async until(id: string, ...status: Task["status"][]): Promise<Task> {
			return waitFor(
				async () => {
					const task = await tasks.get(id, ctx);
					return (status as string[]).includes(task.status) ? task : undefined;
				},
				`${id} to be ${status.join("/")}`,
				async () => `${JSON.stringify(await tasks.get(id, ctx))}\n${reports.join("\n")}`,
			);
		},
	};
	return h;
}

export async function waitFor<T>(
	check: () => Promise<T | undefined | false> | T | undefined | false,
	what: string,
	state: () => Promise<string> | string = () => "",
	timeoutMs = 20_000,
): Promise<T> {
	const end = Date.now() + timeoutMs;
	for (;;) {
		const found = await check();
		if (found) return found;
		if (Date.now() > end) throw new Error(`Waited for ${what}: ${await state()}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
