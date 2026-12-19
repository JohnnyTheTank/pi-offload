/**
 * The extension end to end through a real pi SDK session: the tools as the main agent calls
 * them, the slash commands, agent definitions, git worktree isolation, batched results, the
 * delegation prompt and the events on pi.events. A faux provider plays both agents:
 * the main agent runs `CALL <tool> <json>` prompts literally and echoes tool results back.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
	type ExtensionAPI,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOffload, OFFLOAD_EVENTS, type Offload } from "../src/index.ts";

const WAIT = { timeout: 20_000, interval: 25 };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b?.type === "text")
		.map((b) => b.text)
		.join("");
}
const systemText = (c: Context) =>
	`${c.systemPrompt ?? ""}\n${JSON.stringify(c.messages.filter((m) => m.role === "system"))}`;
function declaredTools(c: Context): string[] {
	const names = new Set((c.tools ?? []).map((t) => t.name));
	for (const m of c.messages) {
		if (m.role !== "system") continue;
		for (const t of m.toolsAdded ?? []) names.add(t.name);
		for (const t of m.toolsRemoved ?? []) names.delete(t.name);
	}
	return [...names];
}

describe("pi-offload extension", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let runtime: ModelRuntime;
	let offload: Offload;
	let main: AgentSession;
	let mainSystem: string[];
	let subTools: Record<string, string[]>;
	let events: { name: string; id: string }[];
	let release: () => void;
	let gate: Promise<void>;
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(async () => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-offload-ext-")));
		repo = path.join(root, "repo");
		agentDir = path.join(root, "agent");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "agents", "docs.md"),
			"---\ndescription: Writes documentation\ntools: read, write\n---\nYou write docs.",
		);
		fs.mkdirSync(repo);
		git(repo, "init", "-q", "-b", "main");
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "init");

		mainSystem = [];
		subTools = {};
		events = [];
		gate = new Promise<void>((r) => (release = r));

		const faux = fauxProvider({ provider: "faux", models: [{ id: "brain" }] });
		const brain: FauxResponseFactory = async (context, options) => {
			const system = systemText(context);
			const last = context.messages.at(-1);
			if (system.includes("You are a background subagent")) {
				const firstUser = textOf(context.messages.find((m) => m.role === "user")?.content);
				const results = context.messages.filter((m) => m.role === "toolResult");
				subTools[firstUser] ??= declaredTools(context);
				if (firstUser.includes("WRITE") && results.length === 0) {
					return fauxAssistantMessage([fauxToolCall("write", { path: "b.txt", content: "b\n" })]);
				}
				if (firstUser.includes("SLOW") && results.length === 0) {
					await new Promise<void>((resolve, reject) => {
						gate.then(resolve);
						options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					});
				}
				return fauxAssistantMessage(`done: ${textOf(last?.content).slice(0, 60)}`);
			}
			mainSystem.push(system);
			if (last?.role === "toolResult") return fauxAssistantMessage(`TOOL ${textOf(last.content)}`);
			const text = textOf(last?.content);
			const call = text.match(/^CALL (\w+) (.*)$/s);
			if (call) return fauxAssistantMessage([fauxToolCall(call[1]!, JSON.parse(call[2]!))]);
			return fauxAssistantMessage("ok");
		};
		faux.setResponses(Array.from({ length: 200 }, () => brain));
		runtime = await ModelRuntime.create({
			authPath: path.join(root, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		});
		runtime.registerNativeProvider(faux.provider);

		offload = createOffload({
			agentDir,
			configFiles: false,
			config: { resultMaxChars: 2000 },
			resultBatchMs: 300,
			subagent: { agentDir, contextFiles: false, skills: false },
			workspace: undefined,
		});
		const listener = (pi: ExtensionAPI) => {
			for (const name of Object.values(OFFLOAD_EVENTS)) {
				pi.events.on(name, (data) => {
					const d = data as { id?: string; task?: string | { id: string } };
					const id = d.id ?? (typeof d.task === "string" ? d.task : d.task?.id) ?? "?";
					events.push({ name, id });
				});
			}
		};
		const loader = new DefaultResourceLoader({
			cwd: repo,
			agentDir,
			noExtensions: true,
			noSkills: true,
			noContextFiles: true,
			extensionFactories: [offload.extension, listener],
		});
		await loader.reload();
		({ session: main } = await createAgentSession({
			cwd: repo,
			agentDir,
			modelRuntime: runtime,
			model: faux.getModel("brain"),
			thinkingLevel: "off",
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(repo),
		}));
		await main.bindExtensions({});
	});

	afterEach(async () => {
		release();
		await offload.tasks.shutdown();
		main.dispose();
		fs.rmSync(root, { recursive: true, force: true });
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	});

	const call = async (tool: string, args: Record<string, unknown>) => {
		await main.prompt(`CALL ${tool} ${JSON.stringify(args)}`);
		return main.getLastAssistantText() ?? "";
	};
	const results = () =>
		main.messages
			.filter((m) => (m as { customType?: string }).customType === "offload-result")
			.map((m) => textOf((m as { content: unknown }).content));
	const done = (id: string) => vi.waitFor(() => expect(offload.tasks.get(id)?.status).toBe("done"), WAIT);

	it("adds the delegation rules and custom agents to the main prompt", async () => {
		await main.prompt("hello");
		expect(mainSystem[0]).toContain("Background subagents (pi-offload)");
		expect(mainSystem[0]).toContain("- docs: Writes documentation (tools: read, write)");
	});

	it("delegates with an agent definition and restricts its tools", async () => {
		expect(await call("delegate", { title: "Docs", task: "write the docs", agent: "docs" })).toMatch(
			/^TOOL Task t1 started with agent docs/,
		);
		await done("t1");
		expect(subTools["write the docs"]?.sort()).toEqual(["read", "scratchpad_read", "scratchpad_write", "write"]);
		expect(await call("delegate", { title: "x", task: "y", agent: "nope" })).toContain('Unknown agent "nope"');
	});

	it("reports results in one batched message and emits events", async () => {
		await call("delegate", { title: "One", task: "first" });
		await call("delegate", { title: "Two", task: "second" });
		await vi.waitFor(() => expect(results().length).toBeGreaterThan(0), WAIT);
		await vi.waitFor(() => expect(results().join("\n")).toContain('Task t2 "Two" done'), WAIT);
		expect(results()).toHaveLength(1);
		expect(results()[0]).toContain('Task t1 "One" done');
		const names = events.filter((e) => e.id === "t1").map((e) => e.name);
		expect(names).toEqual(expect.arrayContaining(["offload:created", "offload:started", "offload:finished"]));
	});

	it("shows status and logs, steers, continues and cancels through the tools", async () => {
		await call("delegate", { title: "Slow", task: "SLOW work" });
		await vi.waitFor(() => expect(offload.tasks.get("t1")?.status).toBe("running"), WAIT);
		expect(await call("task_status", {})).toMatch(/◐ t1 Slow · running/);
		expect(await call("task_steer", { id: "t1", message: "hurry" })).toContain("sent to the running subagent");
		release();
		await done("t1");
		expect(await call("task_status", { id: "t1", log: 5 })).toMatch(/status: done[\s\S]*\[steer\] hurry/);
		expect(await call("task_steer", { id: "t1", message: "one more thing" })).toContain("the task continues");
		await vi.waitFor(() => expect(offload.tasks.get("t1")?.runs).toBe(2), WAIT);
		await done("t1");

		gate = new Promise<void>((r) => (release = r));
		await call("delegate", { title: "Slow 2", task: "SLOW again" });
		await vi.waitFor(() => expect(offload.tasks.get("t2")?.status).toBe("running"), WAIT);
		expect(await call("task_cancel", { id: "all" })).toContain("Cancelled t2");
		expect(offload.tasks.get("t2")).toMatchObject({ status: "cancelled", cancelledBy: "agent" });
		expect(await call("task_status", { id: "t9" })).toContain('Unknown task "t9"');
	});

	it("isolates a task in a git worktree and reports the branch", async () => {
		expect(await call("delegate", { title: "Add B", task: "WRITE b.txt", isolation: "worktree" })).toContain(
			"Task t1 started",
		);
		await done("t1");
		await vi.waitFor(() => expect(results().join()).toContain("commit(s) on branch"), WAIT);
		const branch = offload.tasks.get("t1")!.worktree!.branch;
		expect(git(repo, "show", `${branch}:b.txt`)).toBe("b");
		expect(fs.existsSync(path.join(repo, "b.txt"))).toBe(false);
	});

	it("runs the slash commands", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const out = async (command: string) => {
				log.mockClear();
				await main.prompt(command);
				return log.mock.calls.map((c) => String(c[0])).join("\n");
			};
			expect(await out("/tasks")).toBe("No tasks.");
			await call("delegate", { title: "Slow", task: "SLOW job" });
			await vi.waitFor(() => expect(offload.tasks.get("t1")?.status).toBe("running"), WAIT);
			expect(await out("/tasks t1")).toContain("t1: Slow");
			expect(await out("/steer t1 use tabs")).toBe("t1: steered");
			expect(await out("/scratchpad Use tabs, not spaces")).toBe("#1 saved; delivered to t1");
			expect(await out("/scratchpad")).toBe("#1 user: Use tabs, not spaces");
			expect(await out("/steer t1")).toContain("Usage");
			expect(await out("/offload log t1")).toContain("[steer] use tabs");
			expect(await out("/offload agents")).toContain("- scout:");
			expect(await out("/offload config")).toMatch(/resultMaxChars\s+2000\s+options/);
			const doctor = await out("/offload doctor");
			expect(doctor).toContain("pi-offload doctor");
			expect(doctor).toContain("default subagent model: faux/brain");
			expect(doctor).toContain("subagents share the main session's credentials");
			expect(doctor).toContain("push: new entries reach running subagents");
			expect(doctor).toContain("1 entry in this session");
			expect(await out("/offload nope")).toContain("Usage");
			expect(await out("/cancel all")).toBe("Cancelled t1");
			expect(await out("/cancel t7")).toContain('Unknown task "t7"');
		} finally {
			log.mockRestore();
		}
		// A user steer leaves a note for the main agent, marked as needing no action.
		expect(JSON.stringify(main.messages)).toContain(
			"no action needed: the user sent task t1 a message directly: use tabs",
		);
	});
});
