/**
 * Subagents get the main agent's capabilities: extensions from the agent directory, MCP servers
 * from mcp.json, but not pi-offload itself (no nested delegation). Also checks the usage roll-up
 * and that a task survives a restart of the main session.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	type Context,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOffload, type Offload } from "../src/index.ts";

const WAIT = { timeout: 20_000, interval: 25 };
const here = path.dirname(fileURLToPath(import.meta.url));

const isSubagent = (c: Context) =>
	(c.systemPrompt ?? "").includes("You are a background subagent") ||
	JSON.stringify(c.messages).includes("You are a background subagent");
/** The tools declared to the model: replay toolsAdded/toolsRemoved of the system messages. */
function declaredTools(c: Context): string[] {
	const names = new Set((c.tools ?? []).map((t) => t.name));
	for (const m of c.messages) {
		if (m.role !== "system") continue;
		for (const t of m.toolsAdded ?? []) names.add(t.name);
		for (const t of m.toolsRemoved ?? []) names.delete(t.name);
	}
	return [...names];
}
const toolResults = (c: Context) => c.messages.filter((m) => m.role === "toolResult");

describe("subagent capabilities", () => {
	let dir: string;
	let runtime: ModelRuntime;
	let faux: ReturnType<typeof fauxProvider>;
	let offload: Offload | undefined;
	let main: AgentSession | undefined;
	let subTools: string[][];
	let subResults: string[];
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-offload-caps-"));
		// pi's MCP extension reads mcp.json from the global agent directory, as in the CLI.
		process.env.PI_CODING_AGENT_DIR = dir;
		subTools = [];
		subResults = [];
		const extDir = path.join(dir, "extensions");
		fs.mkdirSync(extDir);
		fs.writeFileSync(
			path.join(extDir, "probe.ts"),
			`export { default } from ${JSON.stringify(path.join(here, "fixtures", "probe-extension.ts"))};\n`,
		);
		// pi-offload installed globally too: it must not load inside subagents.
		fs.writeFileSync(
			path.join(extDir, "offload.ts"),
			`export { default } from ${JSON.stringify(path.join(here, "fixtures", "fake-offload-extension.ts"))};\n`,
		);
		fs.writeFileSync(
			path.join(dir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					probe: {
						command: process.execPath,
						args: [path.join(here, "fixtures", "mcp-server.mjs")],
						exposure: "direct",
					},
				},
			}),
		);

		faux = fauxProvider({ provider: "faux", models: [{ id: "brain" }] });
		const brain: FauxResponseFactory = async (context) => {
			const last = JSON.stringify(context.messages.at(-1));
			if (isSubagent(context)) {
				const results = toolResults(context);
				if (results.length === 0) {
					subTools.push(declaredTools(context));
					return fauxAssistantMessage([fauxToolCall("probe", {})]);
				}
				if (results.length === 1) return fauxAssistantMessage([fauxToolCall("mcp__probe__echo", { text: "hi" })]);
				subResults.push(...results.map((r) => JSON.stringify(r.content)));
				if (last.includes("CONTINUE")) return fauxAssistantMessage("continued with context");
				return fauxAssistantMessage("capabilities ok");
			}
			if (last.includes('"toolResult"')) return fauxAssistantMessage("Delegated.");
			if (last.includes("[offload]")) return fauxAssistantMessage("Noted.");
			if (last.includes("LIMITED")) {
				return fauxAssistantMessage([
					fauxToolCall("delegate", { title: "lim", task: "limited run", agent: "limited" }),
				]);
			}
			return fauxAssistantMessage([fauxToolCall("delegate", { title: "caps", task: "use your tools" })]);
		};
		faux.setResponses(Array.from({ length: 60 }, () => brain));

		runtime = await ModelRuntime.create({
			authPath: path.join(dir, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		});
		runtime.registerNativeProvider(faux.provider);
	});

	afterEach(async () => {
		await offload?.tasks.shutdown();
		main?.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	});

	async function start(sessionManager: SessionManager) {
		offload = createOffload({
			agentDir: dir,
			configFiles: false,
			subagent: { agentDir: dir, contextFiles: false, skills: false },
		});
		const loader = new DefaultResourceLoader({
			cwd: dir,
			agentDir: dir,
			noExtensions: true,
			noSkills: true,
			noContextFiles: true,
			extensionFactories: [offload.extension],
		});
		await loader.reload();
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			modelRuntime: runtime,
			model: faux.getModel("brain"),
			thinkingLevel: "off",
			resourceLoader: loader,
			sessionManager,
		});
		await session.bindExtensions({});
		main = session;
		return session;
	}

	it("sees the parent's extensions and MCP tools but cannot delegate", async () => {
		const session = await start(SessionManager.inMemory(dir));
		await session.prompt("go");
		await vi.waitFor(() => expect(offload!.tasks.get("t1")?.status).toBe("done"), WAIT);

		const tools = subTools[0]!;
		expect(tools).toContain("probe");
		expect(tools).toContain("mcp__probe__echo");
		expect(tools).not.toContain("delegate");
		expect(tools).not.toContain("task_steer");
		expect(subResults.join()).toContain("probe ok");
		expect(subResults.join()).toContain("mcp echo: hi");
		expect(offload!.tasks.get("t1")!.resultText).toBe("capabilities ok");
	});

	it("treats an agent's tools as a strict allowlist, extension and MCP tools included", async () => {
		fs.mkdirSync(path.join(dir, "agents"));
		fs.writeFileSync(path.join(dir, "agents", "limited.md"), "---\ntools: read, mcp__probe__echo\n---\nLimited.");
		const session = await start(SessionManager.inMemory(dir));
		await session.prompt("LIMITED");
		await vi.waitFor(() => expect(offload!.tasks.get("t1")?.status).toBe("done"), WAIT);
		expect(subTools[0]?.sort()).toEqual([
			"ask_question",
			"mcp__probe__echo",
			"read",
			"scratchpad_read",
			"scratchpad_write",
			"watch",
		]);
	});

	it("records subagent usage in the main session", async () => {
		const session = await start(SessionManager.inMemory(dir));
		await session.prompt("go");
		await vi.waitFor(() => expect(offload!.tasks.get("t1")?.status).toBe("done"), WAIT);
		const usage = session.sessionManager.getEntries().filter((e) => e.type === "usage" && e.kind === "subagent");
		expect(usage.length).toBe(offload!.tasks.get("t1")!.turns);
		expect(usage[0]).toMatchObject({ provider: "faux", model: "brain" });
	});

	it("restores tasks after a restart and continues one with its context", async () => {
		const sessionsDir = path.join(dir, "main-sessions");
		const first = await start(SessionManager.create(dir, sessionsDir));
		await first.prompt("go");
		await vi.waitFor(() => expect(offload!.tasks.get("t1")?.status).toBe("done"), WAIT);
		const file = first.sessionManager.getSessionFile()!;
		const childFile = offload!.tasks.get("t1")!.sessionFile;
		expect(childFile && fs.existsSync(childFile)).toBe(true);

		// Restart: new offload instance, main session reopened from its file.
		await offload!.tasks.shutdown();
		first.dispose();
		await start(SessionManager.open(file, sessionsDir));
		const restored = offload!.tasks.get("t1")!;
		expect(restored).toMatchObject({ status: "done", title: "caps", resultText: "capabilities ok" });
		expect(offload!.tasks.transcript("t1").some((e) => e.kind === "tool" && e.name === "probe")).toBe(true);

		await offload!.tasks.steer("t1", "CONTINUE please");
		await vi.waitFor(() => expect(offload!.tasks.get("t1")?.runs).toBe(2), WAIT);
		await vi.waitFor(() => expect(offload!.tasks.get("t1")?.status).toBe("done"), WAIT);
		expect(offload!.tasks.get("t1")!.resultText).toBe("continued with context");
		// New tasks get fresh ids.
		expect(offload!.tasks.start({ title: "x", prompt: "x", cwd: dir }).id).toBe("t2");
	});
});
