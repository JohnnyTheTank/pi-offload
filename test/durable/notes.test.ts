/** Scratchpad, questions, `watch`, agents and models in the durable engine. */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentDefinition } from "../../src/core/agents.ts";
import { BUILTIN_AGENTS } from "../../src/core/agents.ts";
import { ctx, openHarness, type Setup, say, sleep, use, waitFor } from "./helpers.ts";

const folder = () => mkdtempSync(path.join(os.tmpdir(), "offload-notes-"));
const slow = (what: string) => use(["bash", { command: `sleep 0.3; echo ${what}` }]);

describe("scratchpad", () => {
	it("a note reaches a working task before its next step, and starts no run", async () => {
		const child: Setup["child"] = ({ text }) => {
			if (text.startsWith("<user> writer"))
				return text.includes("#1 saved") ? say("wrote") : use(["scratchpad_write", { text: "The port is 4711" }]);
			return text.includes("waited") ? say(text.includes("4711") ? "port 4711" : "no port") : slow("waited");
		};
		const h = await openHarness({ cwd: folder(), child });
		await h.start({ task: "reader" });
		await waitFor(async () => (await h.tasks.get("t1", ctx)).toolCalls === 1, "the tool call");
		await h.start({ task: "writer" });
		expect((await h.until("t1", "done")).resultText).toBe("port 4711");
		await h.until("t2", "done");
		expect(h.requests.find((r) => r.text.startsWith("<user> writer"))!.text).toContain(
			"Other background tasks right now",
		);
		expect((await h.mainTexts()).some((t) => t.includes("4711"))).toBe(true);
	});

	it("a note to main wakes the main agent while the task works", async () => {
		const h = await openHarness({
			cwd: folder(),
			main: ({ text }) => say(text.includes("error in the log") ? "The log has an error." : "ok"),
			child: ({ text }) => {
				if (text.includes("finished waiting")) return say("done");
				return text.includes("saved")
					? slow("finished waiting")
					: use(["scratchpad_write", { text: "error in the log", to: ["main"] }]);
			},
		});
		await h.start({ task: "x" });
		await waitFor(async () => (await h.mainTexts()).includes("The log has an error."), "the answer");
		expect((await h.tasks.get("t1", ctx)).status).toBe("running");
		await h.until("t1", "done");
	});

	it("a question is tracked, and its answer continues a finished task", async () => {
		const h = await openHarness({
			cwd: folder(),
			child: ({ text }) => {
				if (text.includes("Use blue")) return say("made it blue");
				return text.includes("Question #1 sent")
					? say("waiting for the colour")
					: use(["ask_question", { question: "Which colour?" }]);
			},
		});
		await h.start({ task: "x" });
		const asked = await h.until("t1", "done");
		expect(asked.question).toMatchObject({ seq: 1, text: "Which colour?", to: ["main"] });
		await h.tasks.steer("t1", "Use blue", ctx);
		const task = await waitFor(async () => {
			const t = await h.tasks.get("t1", ctx);
			return t.resultText === "made it blue" && t;
		}, "the answer");
		expect(task.question).toBeUndefined();
	});

	it("an answer in the scratchpad continues the task that asked", async () => {
		const h = await openHarness({
			cwd: folder(),
			child: ({ text }) => {
				if (text.includes("was answered in scratchpad entry #2"))
					return say(text.includes("port 80") ? "got it" : "no note");
				return text.includes("sent to t2")
					? say("open")
					: use(["ask_question", { question: "Which port?", to: ["t2"] }]);
			},
		});
		await h.start({ task: "x" });
		await h.until("t1", "done");
		await h.tasks.write({ kind: "main" }, { text: "port 80", to: ["t1"] }, ctx);
		await waitFor(async () => (await h.tasks.get("t1", ctx)).resultText === "got it", "the answer");
	});

	it("has no scratchpad tools when it is off", async () => {
		const h = await openHarness({ cwd: folder(), config: { scratchpad: "off" } });
		await h.start({ task: "x" });
		await h.until("t1", "done");
		const { tools } = h.requests.find((r) => r.who === "child")!;
		expect(tools).toContain("watch");
		expect(tools).not.toContain("scratchpad_write");
	});
});

describe("watch", () => {
	it("returns the matching line of a file; the time does not count for the limit", async () => {
		const cwd = folder();
		const log = path.join(cwd, "log");
		writeFileSync(log, "old ERROR\n");
		const h = await openHarness({
			cwd,
			config: { timeoutMinutes: 0.4 / 60 },
			child: ({ text }) =>
				text.includes("new ERROR") ? say("seen") : use(["watch", { file: "log", pattern: "ERROR", timeout: 20 }]),
		});
		await h.start({ task: "x" });
		await sleep(900);
		appendFileSync(log, "fine\nnew ERROR\n");
		const task = await h.until("t1", "done");
		expect(task.resultText).toBe("seen");
		expect(task.wrappedUp).toBeUndefined();
	});

	it("ends when a message arrives", async () => {
		const h = await openHarness({
			cwd: folder(),
			child: ({ text }) => (text.includes("stop now") ? say("stopped") : use(["watch", {}])),
		});
		await h.start({ task: "x" });
		await waitFor(async () => (await h.tasks.get("t1", ctx)).activity === "watch a message", "the watch");
		await h.tasks.steer("t1", "stop now", ctx);
		expect((await h.until("t1", "done")).resultText).toBe("stopped");
	});

	it("refuses to wait next to other calls", async () => {
		const h = await openHarness({
			cwd: folder(),
			child: ({ text }) =>
				text.includes("Not waiting") ? say("refused") : use(["bash", { command: "false" }], ["watch", {}]),
		});
		await h.start({ task: "x" });
		expect((await h.until("t1", "done")).resultText).toBe("refused");
	});
});

describe("agents and models", () => {
	const reader: AgentDefinition = {
		name: "reader",
		description: "Reads",
		systemPrompt: "You only read.",
		tools: ["read", "grep"],
		tier: "fast",
		source: "builtin",
	} as unknown as AgentDefinition;

	it("an agent file sets tools, prompt and model", async () => {
		const h = await openHarness({
			cwd: folder(),
			agents: () => [...BUILTIN_AGENTS, reader],
			config: { models: { fast: "faux/fast:low" } },
		});
		const task = await h.start({ task: "x", agent: "reader" });
		expect(task).toMatchObject({ agent: "reader", modelLabel: "faux/fast:low" });
		await h.until("t1", "done");
		const child = h.requests.find((r) => r.who === "child")!;
		expect(child.system).toContain("You only read.");
		expect(child.system).toContain("You are a background subagent");
		expect(child.tools).toContain("read");
		expect(child.tools).toContain("watch");
		expect(child.tools).not.toContain("bash");
	});

	it("an agent without a shell can still search", async () => {
		const cwd = folder();
		mkdirSync(path.join(cwd, "src", "node_modules"), { recursive: true });
		writeFileSync(path.join(cwd, "src", "a.ts"), "const port = 1;\nconst PORT = 2;\n");
		writeFileSync(path.join(cwd, "src", "node_modules", "b.ts"), "const port = 3;\n");
		const h = await openHarness({
			cwd,
			child: ({ text }) =>
				text.includes("toolResult")
					? say("found")
					: use(
							["grep", { pattern: "port", glob: "*.ts", ignoreCase: true }],
							["find", { pattern: "*.ts" }],
							["find", { pattern: "src/*.ts" }],
							["ls", { path: "src" }],
							["grep", { pattern: "$(touch hacked)", literal: true, path: "-r" }],
						),
		});
		await h.start({ task: "x", agent: "scout" });
		await h.until("t1", "done");
		const last = h.requests.filter((r) => r.who === "child").at(-1)!;
		expect(last.tools).toEqual(expect.arrayContaining(["read", "grep", "find", "ls", "watch"]));
		expect(last.tools).not.toContain("bash");
		const results = last.text.split("<toolResult> ").slice(1);
		expect(results[0]!.trim()).toBe("src/a.ts:1:const port = 1;\nsrc/a.ts:2:const PORT = 2;");
		expect(results[1]!.trim()).toBe("src/a.ts");
		expect(results[2]!.trim()).toBe("src/a.ts");
		expect(results[3]!.trim()).toBe("a.ts\nnode_modules/");
		expect(results[4]).toContain("No such file");
		expect(existsSync(path.join(cwd, "hacked"))).toBe(false);
		// The others do not get them.
		await h.start({ task: "x" });
		await h.until("t2", "done");
		expect(h.requests.filter((r) => r.who === "child").at(-1)!.tools).not.toContain("grep");
		await h.ask("hi");
		expect(h.requests.at(-1)!.tools).not.toContain("grep");
	});

	it("names what is wrong with a delegate call", async () => {
		const h = await openHarness({ cwd: folder() });
		await expect(h.start({ task: "x", agent: "nobody" })).rejects.toThrow('Unknown agent "nobody"');
		await expect(h.start({ task: "x", model: "faux/none" })).rejects.toThrow('Unknown model "faux/none"');
		await expect(h.tasks.steer("t9", "x", ctx)).rejects.toThrow('Unknown task "t9"');
	});

	it("shows what a task did", async () => {
		const h = await openHarness({
			cwd: folder(),
			main: ({ text }) =>
				text.includes("transcript entries") ? say("read it") : use(["task_status", { id: "1", log: 5 }]),
			child: ({ text }) => (text.includes("hello") ? say("said hello") : use(["bash", { command: "echo hello" }])),
		});
		await h.start({ task: "x" });
		await h.until("t1", "done");
		await h.ask("how is it");
		const status = (await h.mainTexts()).find((t) => t.includes("transcript entries"))!;
		expect(status).toContain("[prompt] x");
		expect(status).toContain("[tool] bash echo hello");
		expect(status).toContain("[assistant] said hello");
	});
});
