import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { summarizeArgs } from "../src/core/child-session.ts";
import {
	describeWatch,
	WATCH_LINES_MAX,
	type WatchOutcome,
	waitForMessage,
	watchCommand,
	watchFile,
	watchPattern,
} from "../src/core/watch.ts";
import { watchExtension } from "../src/extension/watch.ts";

/** Fast timings: the defaults are made for people, not for tests. */
const FAST = { pollMs: 10, settleMs: 40, idleFlushMs: 80 };

let dir: string;
let log: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "offload-watch-"));
	log = path.join(dir, "app.log");
});
afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});
const append = (text: string, file = log) => fs.appendFileSync(file, text);
const later = (ms: number, fn: () => void) => void setTimeout(fn, ms);

describe("watchFile", () => {
	it("returns only new lines that match, and the next watch continues after them", async () => {
		append("ERROR old\nINFO old\n");
		later(30, () => append("INFO a\nERROR one\nINFO b\n"));
		const first = await watchFile(log, { ...FAST, timeoutMs: 2000, pattern: /ERROR/ });
		expect(first).toMatchObject({ end: "match", lines: ["ERROR one"], skipped: 2, dropped: 0 });
		// Written while nobody watched: not lost, and "ERROR one" does not come again.
		append("ERROR two\n");
		const second = await watchFile(log, { ...FAST, timeoutMs: 2000, pattern: /ERROR/, cursor: first.cursor });
		expect(second.lines).toEqual(["ERROR two"]);
		expect(second.elapsedMs).toBeLessThan(500);
	});

	it("collects the lines of one burst and puts a line together that was written in pieces", async () => {
		append("");
		later(20, () => append("ERROR a\nERR"));
		later(40, () => append("OR b\r\nERROR ü\n"));
		const outcome = await watchFile(log, { ...FAST, timeoutMs: 2000, pattern: /^ERROR/ });
		expect(outcome.lines).toEqual(["ERROR a", "ERROR b", "ERROR ü"]);
	});

	it("without a pattern returns any new line, and with from_start the lines already there", async () => {
		append("first\n");
		later(20, () => append("second\n"));
		expect((await watchFile(log, { ...FAST, timeoutMs: 2000 })).lines).toEqual(["second"]);
		expect((await watchFile(log, { ...FAST, timeoutMs: 2000, fromStart: true })).lines).toEqual(["first", "second"]);
	});

	it("gives up after the timeout and names the last line it saw", async () => {
		append("");
		later(20, () => append("INFO still fine\n"));
		const outcome = await watchFile(log, { ...FAST, timeoutMs: 150, pattern: /ERROR/ });
		expect(outcome).toMatchObject({ end: "timeout", lines: [], skipped: 1, lastLine: "INFO still fine" });
		expect(describeWatch(outcome, "app.log", "file")).toContain(
			"Nothing matched in app.log within 0s (1 other new line).",
		);
	});

	it("ends at once when it is stopped or aborted, with what it has", async () => {
		append("");
		let stop!: (reason: string) => void;
		const stopped = new Promise<string>((resolve) => (stop = resolve));
		later(30, () => stop("a message from the user arrived"));
		const outcome = await watchFile(log, { ...FAST, timeoutMs: 5000, pattern: /ERROR/, stopped });
		expect(outcome).toMatchObject({ end: "stopped", reason: "a message from the user arrived" });
		expect(outcome.elapsedMs).toBeLessThan(1000);
		expect(describeWatch(outcome, "app.log", "file")).toMatch(
			/^Stopped watching app.log after 0s: a message from the user/,
		);

		const abort = new AbortController();
		later(30, () => abort.abort());
		expect((await watchFile(log, { ...FAST, timeoutMs: 5000, signal: abort.signal })).end).toBe("aborted");
		abort.abort();
		expect((await watchFile(log, { ...FAST, timeoutMs: 5000, signal: abort.signal })).end).toBe("aborted");
	});

	it("waits for a file that does not exist yet, and follows one that is truncated or replaced", async () => {
		later(30, () => append("ERROR at start\n"));
		const first = await watchFile(log, { ...FAST, timeoutMs: 2000, pattern: /ERROR/ });
		expect(first.lines).toEqual(["ERROR at start"]);
		expect(first.notes.join()).toContain("does not exist yet");

		later(30, () => fs.writeFileSync(log, "ERROR new\n"));
		const second = await watchFile(log, { ...FAST, timeoutMs: 2000, pattern: /ERROR/, cursor: first.cursor });
		expect(second.lines).toEqual(["ERROR new"]);
		expect(second.notes.join()).toContain("truncated");

		later(30, () => {
			fs.renameSync(log, `${log}.1`);
			fs.writeFileSync(log, "ERROR rotated, and longer than before\n");
		});
		const third = await watchFile(log, { ...FAST, timeoutMs: 2000, pattern: /ERROR/, cursor: second.cursor });
		expect(third.lines).toEqual(["ERROR rotated, and longer than before"]);
		expect(third.notes.join()).toMatch(/replaced|gone/);
	});

	it("takes a last line without a line break once nothing follows it", async () => {
		append("");
		later(20, () => append("Continue? [y/N] "));
		const outcome = await watchFile(log, { ...FAST, timeoutMs: 2000, pattern: /\[y\/N\]/ });
		expect(outcome.lines).toEqual(["Continue? [y/N] "]);
		// The cursor is behind it: it is not reported twice.
		const next = await watchFile(log, { ...FAST, timeoutMs: 150, pattern: /\[y\/N\]/, cursor: outcome.cursor });
		expect(next.end).toBe("timeout");
	});

	it("shows a limited number of matches and counts the rest", async () => {
		append("");
		later(20, () => append(Array.from({ length: WATCH_LINES_MAX + 5 }, (_, i) => `ERROR ${i}\n`).join("")));
		const outcome = await watchFile(log, { ...FAST, timeoutMs: 2000, pattern: /ERROR/ });
		expect(outcome.lines).toHaveLength(WATCH_LINES_MAX);
		expect(outcome.dropped).toBe(5);
		const text = describeWatch(outcome, "app.log", "file");
		expect(text).toContain(`${WATCH_LINES_MAX + 5} new matching lines in app.log`);
		expect(text).toContain("… and 5 more matching lines, not shown.");
		expect(text).toContain("it continues after these lines");
	});
});

describe.skipIf(process.platform === "win32")("watchCommand", () => {
	const base = () => ({ cwd: dir, everyMs: 20, timeoutMs: 5000 });
	/** Change things only after the command ran once (it leaves the file "ran"), however slow the machine is. */
	const afterFirstRun = (fn: () => void) => {
		const marker = path.join(dir, "ran");
		fs.rmSync(marker, { force: true });
		const timer = setInterval(() => {
			if (!fs.existsSync(marker)) return;
			clearInterval(timer);
			fn();
		}, 5);
	};

	it("runs the command until a line of its output matches", async () => {
		fs.writeFileSync(log, "starting\n");
		afterFirstRun(() => append("listening on :3000\n"));
		const outcome = await watchCommand("cat app.log; touch ran", { ...base(), pattern: /listening/ });
		expect(outcome).toMatchObject({ end: "match", lines: ["listening on :3000"], exitCode: 0 });
		expect(outcome.runs).toBeGreaterThan(1);
		expect(describeWatch(outcome, "`cat app.log`", "command")).toContain("1 matching line in `cat app.log`");
	});

	it("without a pattern waits for the output or the exit code to change", async () => {
		fs.writeFileSync(log, "v1\n");
		afterFirstRun(() => fs.writeFileSync(log, "v2\n"));
		const changed = await watchCommand("cat app.log; touch ran", base());
		expect(changed).toMatchObject({ end: "change", lines: ["v2"] });
		expect(describeWatch(changed, "`cat app.log`", "command", false)).toMatch(/The output of `cat app.log` changed/);

		afterFirstRun(() => fs.writeFileSync(path.join(dir, "ready"), ""));
		// The marker comes after the check, so the first run's exit code is the one before the change.
		const code = await watchCommand("test -f ready; status=$?; touch ran; exit $status", base());
		expect(code).toMatchObject({ end: "change", exitCode: 0, lines: [] });
		expect(describeWatch(code, "`test -f ready`", "command", false)).toContain("(no output)");
	});

	it("times out, and a stop ends even a command that hangs", async () => {
		const quiet = await watchCommand("echo same", { ...base(), timeoutMs: 120 });
		expect(quiet).toMatchObject({ end: "timeout", lastLine: "same" });
		expect(describeWatch(quiet, "`echo same`", "command", false)).toMatch(
			/Nothing changed in `echo same` within 0s \(\d+ runs/,
		);

		let stop!: (reason: string) => void;
		const stopped = new Promise<string>((resolve) => (stop = resolve));
		later(50, () => stop("a message arrived"));
		const started = Date.now();
		const hung = await watchCommand("sleep 30", { ...base(), stopped });
		expect(hung.end).toBe("stopped");
		expect(Date.now() - started).toBeLessThan(2000);

		const slow = await watchCommand("sleep 30", { ...base(), timeoutMs: 100, runTimeoutMs: 50, pattern: /x/ });
		expect(slow.end).toBe("timeout");
		expect(slow.notes.join()).toContain("took longer than");
	});
});

describe("waitForMessage", () => {
	it("waits until a message ends it, it is aborted or the time is up", async () => {
		let stop!: (reason: string) => void;
		const stopped = new Promise<string>((resolve) => (stop = resolve));
		later(30, () => stop("a message from the dispatcher arrived"));
		const answered = await waitForMessage({ timeoutMs: 5000, stopped });
		expect(answered).toMatchObject({ end: "stopped", reason: "a message from the dispatcher arrived" });
		expect(answered.elapsedMs).toBeLessThan(1000);
		expect(describeWatch(answered, "", "message")).toBe(
			"A message from the dispatcher arrived after 0s of waiting. Read it and go on.",
		);

		const quiet = await waitForMessage({ timeoutMs: 50 });
		expect(quiet.end).toBe("timeout");
		expect(describeWatch(quiet, "", "message")).toMatch(/^No message arrived within 0s\. .*name the open question/);

		const abort = new AbortController();
		later(20, () => abort.abort());
		const cancelled = await waitForMessage({ timeoutMs: 5000, signal: abort.signal });
		expect(describeWatch(cancelled, "", "message")).toBe("Waiting was cancelled after 0s.");
	});
});

describe("summarizeArgs for watch", () => {
	it("names what the task waits for", () => {
		expect(summarizeArgs({ file: "logs/server.log", pattern: "ERROR|FATAL" }, "watch")).toBe(
			"logs/server.log /ERROR|FATAL/",
		);
		expect(summarizeArgs({ command: "curl -sf  localhost:3000" }, "watch")).toBe("$ curl -sf localhost:3000");
		expect(summarizeArgs({ timeout: 300 }, "watch")).toBe("a message");
		expect(summarizeArgs({ file: "a".repeat(100) }, "watch")).toHaveLength(80);
		// Other tools keep their summary.
		expect(summarizeArgs({ path: "src", pattern: "x" }, "grep")).toBe("src");
	});
});

describe("watchPattern", () => {
	it("builds the pattern and explains a broken one", () => {
		expect(watchPattern(undefined)).toBeUndefined();
		expect(watchPattern("error", true)?.test("ERROR")).toBe(true);
		expect(watchPattern("error")?.test("ERROR")).toBe(false);
		expect(() => watchPattern("(")).toThrow(/not a valid regular expression/);
	});
});

describe("watch tool", () => {
	function mount(activeTools = ["read", "bash", "watch"]) {
		type Tool = {
			execute(
				id: string,
				params: object,
				signal: AbortSignal | undefined,
				onUpdate: undefined,
				ctx: { cwd: string },
			): Promise<{ content: { text: string }[]; details: Partial<WatchOutcome> }>;
		};
		let tool!: Tool;
		let wake: (reason: string) => void = () => {};
		let unsubscribed = false;
		const handlers = new Map<string, ((event: unknown) => void)[]>();
		const pi = {
			registerTool: (t: Tool) => (tool = t),
			on: (name: string, handler: (event: unknown) => void) =>
				handlers.set(name, [...(handlers.get(name) ?? []), handler]),
			getActiveTools: () => activeTools,
		};
		watchExtension({
			...FAST,
			onMessage: (fn) => {
				wake = fn;
				return () => {
					unsubscribed = true;
				};
			},
		})(pi as unknown as ExtensionAPI);
		return {
			wake: (reason: string) => wake(reason),
			fire: (name: string, event: unknown = {}) => {
				for (const handler of handlers.get(name) ?? []) handler(event);
			},
			/** The model's step: its tool calls, the watch itself with the id `run` uses. */
			step: (...names: string[]) => {
				const content = names.map((name, i) => ({ type: "toolCall", id: name === "watch" ? "id" : `c${i}`, name }));
				for (const handler of handlers.get("message_end") ?? []) handler({ message: { role: "assistant", content } });
			},
			unsubscribed: () => unsubscribed,
			run: async (params: object) =>
				(await tool.execute("id", params, undefined, undefined, { cwd: dir })).content[0]!.text,
		};
	}

	it("follows a file relative to the task's folder and continues on the next call", async () => {
		const tool = mount();
		append("ERROR before\n");
		later(30, () => append("ERROR one\n"));
		expect(await tool.run({ file: "app.log", pattern: "ERROR", timeout: 5 })).toContain(
			"1 new matching line in app.log",
		);
		append("ERROR two\n");
		const text = await tool.run({ file: "app.log", pattern: "ERROR", timeout: 5 });
		expect(text).toContain("ERROR two");
		expect(text).not.toContain("ERROR one");
	});

	it("ends when a message for the agent arrives, also one that came just before the watch", async () => {
		const tool = mount();
		append("");
		later(30, () => tool.wake("a message from the dispatcher arrived"));
		const started = Date.now();
		expect(await tool.run({ file: "app.log", pattern: "ERROR", timeout: 60 })).toMatch(
			/^Stopped watching app.log after 0s: a message from the dispatcher arrived\. Read it first\./,
		);
		expect(Date.now() - started).toBeLessThan(2000);
		// It came while the model was writing the call: pi delivers it only after the tool calls.
		tool.wake("a scratchpad entry for you arrived");
		expect(await tool.run({ file: "app.log", timeout: 60 })).toContain("a scratchpad entry for you arrived");
		// After the turn pi has handed it over; the next watch waits again.
		tool.fire("turn_end");
		expect(await tool.run({ file: "app.log", timeout: 0.2 })).toContain("Nothing matched");
		tool.fire("session_shutdown");
		expect(tool.unsubscribed()).toBe(true);
	});

	it.skipIf(process.platform === "win32")("runs a command in the task's folder", async () => {
		const tool = mount();
		later(60, () => fs.writeFileSync(path.join(dir, "ready"), ""));
		expect(await tool.run({ command: "ls", pattern: "ready", every: 0.02, timeout: 5 })).toContain(
			"1 matching line in `ls`",
		);
	});

	it("checks its input and respects an agent's tool allowlist", async () => {
		const tool = mount();
		await expect(tool.run({ file: "a", command: "b" })).rejects.toThrow(/either `file` or `command`, not both/);
		await expect(tool.run({ pattern: "x" })).rejects.toThrow(/needs a `file` or a `command`/);
		await expect(tool.run({ file: "app.log", pattern: "(" })).rejects.toThrow(/not a valid regular expression/);
		const readOnly = mount(["read", "watch"]);
		await expect(readOnly.run({ command: "ls" })).rejects.toThrow(/no shell/);
		append("");
		expect(await readOnly.run({ file: "app.log", timeout: 0.1 })).toContain("Nothing matched");
		await expect(mount(["watch"]).run({ file: "app.log" })).rejects.toThrow(/may not read files/);
	});

	it("without file and command waits only for a message, also in an agent without read or bash", async () => {
		const tool = mount(["watch"]);
		later(30, () => tool.wake("a message from the dispatcher arrived"));
		expect(await tool.run({ timeout: 60 })).toBe(
			"A message from the dispatcher arrived after 0s of waiting. Read it and go on.",
		);
		tool.fire("turn_end");
		expect(await tool.run({ timeout: 0.05 })).toMatch(/^No message arrived/);
	});

	it("does not wait for a message next to other calls of the same step, whose results it has not seen", async () => {
		const tool = mount();
		tool.step("bash", "read", "bash", "watch");
		const started = Date.now();
		expect(await tool.run({ timeout: 60 })).toBe(
			"Not waiting: you called watch in the same step as bash, read, so you have not seen their results yet. Check them first. If the answer is then the only thing left, call watch alone in its step.",
		);
		expect(Date.now() - started).toBeLessThan(500);
		// A report next to the wait is fine, and so is a wait alone.
		tool.step("scratchpad_write", "watch");
		expect(await tool.run({ timeout: 0.05 })).toMatch(/^No message arrived/);
		tool.step("watch");
		expect(await tool.run({ timeout: 0.05 })).toMatch(/^No message arrived/);
		// Following a file next to other calls is not affected.
		append("");
		tool.step("bash", "watch");
		expect(await tool.run({ file: "app.log", timeout: 0.1 })).toContain("Nothing matched");
	});
});
