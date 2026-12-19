/**
 * End-to-end through the real pi SDK, without an LLM: pi-ai's faux provider plays both the
 * main agent and the subagent. Checks that the main session stays usable while a subagent
 * runs, that steering reaches the subagent, and that the result comes back on its own.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type FauxResponseFactory, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDispatch, type Dispatch } from "../src/index.ts";

const WAIT = { timeout: 10_000, interval: 20 };

/** A gate the subagent's first LLM call waits on, so the test controls when it finishes. */
function gate() {
	let open!: () => void;
	const opened = new Promise<void>((r) => (open = r));
	const wait = (signal?: AbortSignal) =>
		new Promise<void>((resolve, reject) => {
			opened.then(resolve);
			signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
		});
	return { open, wait };
}

const lastAssistantText = (s: AgentSession) => s.getLastAssistantText() ?? "";

describe("pi-dispatch with the real SDK", () => {
	let dir: string;
	let main: AgentSession;
	let dispatch: Dispatch;
	let subCalls: string[];
	let subModels: string[];
	let runtime: ModelRuntime;
	let loaderFor: (d: Dispatch) => Promise<DefaultResourceLoader>;
	let g: ReturnType<typeof gate>;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dispatch-test-"));
		subCalls = [];
		subModels = [];
		g = gate();

		const faux = fauxProvider({ provider: "faux", models: [{ id: "brain" }, { id: "worker", reasoning: true }] });
		const brain: FauxResponseFactory = async (context, options, _state, model) => {
			const all = JSON.stringify(context.messages);
			const last = JSON.stringify(context.messages.at(-1));
			if (all.includes("You are a background subagent")) {
				subCalls.push(last);
				subModels.push(`${model.id}:${options?.reasoning ?? "off"}`);
				if (all.includes("STEER: use blue")) return fauxAssistantMessage("sub result: blue");
				await g.wait(options?.signal);
				return fauxAssistantMessage("sub result: red");
			}
			if (last.includes('"toolResult"')) return fauxAssistantMessage("Started it, I'll report back.");
			if (last.includes("[dispatch] Task")) return fauxAssistantMessage(`Summary: ${last.includes("blue") ? "blue" : "red"}`);
			if (last.includes("quick question")) return fauxAssistantMessage("quick answer");
			return fauxAssistantMessage([fauxToolCall("delegate", { title: "paint", task: "paint the thing" })]);
		};
		faux.setResponses(Array.from({ length: 40 }, () => brain));

		runtime = await ModelRuntime.create({
			authPath: path.join(dir, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		});
		runtime.registerNativeProvider(faux.provider);

		// No modelRuntime option: the subagent must pick up the main session's runtime,
		// otherwise it would not know the faux provider at all.
		dispatch = createDispatch({ subagent: { agentDir: dir, contextFiles: false, skills: false } });
		loaderFor = async (d) => {
			const loader = new DefaultResourceLoader({
				cwd: dir,
				agentDir: dir,
				noExtensions: true,
				noSkills: true,
				noContextFiles: true,
				extensionFactories: [d.extension],
			});
			await loader.reload();
			return loader;
		};
		main = await mainSession(dispatch, faux.getModel("brain")!);
	});

	async function mainSession(d: Dispatch, model: ReturnType<typeof runtime.getModel>) {
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			modelRuntime: runtime,
			model,
			thinkingLevel: "off",
			resourceLoader: await loaderFor(d),
			sessionManager: SessionManager.inMemory(dir),
		});
		return session;
	}

	afterEach(async () => {
		await dispatch.tasks.shutdown();
		main.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("delegates, stays responsive, takes steering and reports the result by itself", async () => {
		expect(main.getActiveToolNames()).toEqual(expect.arrayContaining(["delegate", "task_status", "task_steer", "task_cancel"]));

		await main.prompt("please paint");
		expect(lastAssistantText(main)).toBe("Started it, I'll report back.");
		const t1 = dispatch.tasks.get("t1")!;
		expect(t1.status).toBe("running");
		await vi.waitFor(() => expect(subCalls.length).toBe(1), WAIT);

		// The main agent answers while the subagent still works.
		expect(main.isStreaming).toBe(false);
		await main.prompt("quick question");
		expect(lastAssistantText(main)).toBe("quick answer");
		expect(dispatch.tasks.get("t1")!.status).toBe("running");

		// Steer the running subagent, then let its current call finish.
		await dispatch.tasks.steer("t1", "STEER: use blue");
		g.open();

		await vi.waitFor(() => expect(dispatch.tasks.get("t1")!.status).toBe("done"), WAIT);
		expect(dispatch.tasks.get("t1")!.resultText).toBe("sub result: blue");
		expect(subCalls.at(-1)).toContain("STEER: use blue");

		// The main agent was told about the direct steering before the result turn.
		const notes = main.messages.filter((m) => (m as { customType?: string }).customType === "dispatch-note");
		expect(JSON.stringify(notes)).toContain("STEER: use blue");

		// The result arrived in the main session and triggered a turn on its own.
		await vi.waitFor(() => expect(lastAssistantText(main)).toBe("Summary: blue"), WAIT);
	});

	it("cancels a running subagent", async () => {
		await main.prompt("please paint");
		await vi.waitFor(() => expect(subCalls.length).toBe(1), WAIT);
		const task = await dispatch.tasks.cancel("t1", "user");
		expect(task.status).toBe("cancelled");
		expect(main.isStreaming).toBe(false);
	});

	it("runs subagents on a different model and thinking level than the main agent", async () => {
		main.dispose();
		await dispatch.tasks.shutdown();
		dispatch = createDispatch({ model: "faux/worker:high", subagent: { agentDir: dir, contextFiles: false, skills: false } });
		main = await mainSession(dispatch, runtime.getModel("faux", "brain"));

		await main.prompt("please paint");
		g.open();
		await vi.waitFor(() => expect(dispatch.tasks.get("t1")!.status).toBe("done"), WAIT);
		expect(dispatch.tasks.get("t1")!.modelLabel).toBe("faux/worker:high");
		expect(subModels[0]).toBe("worker:high");
		expect(main.model?.id).toBe("brain");
	});

	it("continues a finished task with its context", async () => {
		await main.prompt("please paint");
		g.open();
		await vi.waitFor(() => expect(dispatch.tasks.get("t1")!.status).toBe("done"), WAIT);
		expect(dispatch.tasks.get("t1")!.resultText).toBe("sub result: red");

		await dispatch.tasks.steer("t1", "STEER: use blue");
		await vi.waitFor(() => expect(dispatch.tasks.get("t1")!.runs).toBe(2), WAIT);
		await vi.waitFor(() => expect(dispatch.tasks.get("t1")!.status).toBe("done"), WAIT);
		expect(dispatch.tasks.get("t1")!.resultText).toBe("sub result: blue");
		// The continuation saw the earlier conversation.
		expect(subCalls.at(-1)).toContain("STEER: use blue");
		expect(subCalls.length).toBe(2);
	});
});
