import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { formatNote, notesDigest } from "../src/core/format.ts";
import { isFor, readerOf, Scratchpad, ScratchpadError } from "../src/core/scratchpad.ts";
import { SCRATCHPAD_WRITES_MAX, SCRATCHPAD_WRITES_WINDOW_MS } from "../src/core/tool-specs.ts";
import type { ScratchpadAuthor, ScratchpadEntry } from "../src/core/types.ts";
import { scratchpadExtension } from "../src/extension/scratchpad.ts";

const t1: ScratchpadAuthor = { kind: "task", id: "t1", title: "Build the API" };
const t2: ScratchpadAuthor = { kind: "task", id: "t2", title: "Write the client" };

describe("Scratchpad", () => {
	it("numbers entries, normalizes input and reads with filters", () => {
		const pad = new Scratchpad();
		const a = pad.write(t1, { text: "  GET /users returns {id, name}  ", topic: "  api  " }).entry;
		const b = pad.write(t2, { text: "I edit src/client.ts", to: ["T1", "1", "t1"] }).entry;
		pad.write({ kind: "main" }, { text: "Use tabs", topic: "style" });
		expect(a).toMatchObject({ seq: 1, text: "GET /users returns {id, name}", topic: "api" });
		expect(b.to).toEqual(["t1"]);
		expect(pad.size).toBe(3);
		expect(pad.last).toBe(3);
		expect(pad.read({ topic: "API" }).map((e) => e.seq)).toEqual([1]);
		expect(pad.read({ since: 1 }).map((e) => e.seq)).toEqual([2, 3]);
		expect(pad.read({ limit: 1 }).map((e) => e.seq)).toEqual([3]);
	});

	it("addresses the main agent by any of its names", () => {
		const pad = new Scratchpad();
		const { entry } = pad.write(t1, { text: "for you", to: ["Dispatcher", "main agent", "user"] });
		expect(entry.to).toEqual(["main"]);
		expect(pad.unread("main")).toHaveLength(1);
		expect(pad.unread("t2")).toHaveLength(0);
	});

	it("rejects empty and too long entries", () => {
		const pad = new Scratchpad();
		expect(() => pad.write(t1, { text: "   " })).toThrow(ScratchpadError);
		expect(() => pad.write(t1, { text: "x".repeat(2001) })).toThrow(/limit is 2000/);
		expect(pad.size).toBe(0);
	});

	it("tracks unread entries per reader: not own entries, not entries addressed to others", () => {
		const pad = new Scratchpad();
		pad.write(t1, { text: "for everyone" });
		pad.write(t1, { text: "only for t3", to: ["t3"] });
		pad.write(t2, { text: "from t2" });
		expect(pad.unread("t1").map((e) => e.text)).toEqual(["from t2"]);
		expect(pad.unread("t2").map((e) => e.text)).toEqual(["for everyone"]);
		expect(pad.unread("t3").map((e) => e.text)).toEqual(["for everyone", "only for t3", "from t2"]);
		pad.markSeen("t3", 2);
		expect(pad.unread("t3").map((e) => e.seq)).toEqual([3]);
		pad.markSeen("t3", 1); // never goes back
		expect(pad.seen("t3")).toBe(2);
		// Writing does not move the writer's cursor past entries it has not seen.
		expect(pad.seen("t2")).toBe(0);
	});

	it("asks subscribers to take new entries and reports who did", () => {
		const pad = new Scratchpad();
		const got: Record<string, number[]> = { t1: [], t2: [], t3: [] };
		pad.subscribe("t1", (e) => got.t1!.push(e.seq) > 0);
		const off2 = pad.subscribe("t2", (e) => got.t2!.push(e.seq) > 0);
		pad.subscribe("t3", () => false); // idle: does not take it
		const events: string[][] = [];
		pad.on("entry", (_e, to) => events.push(to));

		expect(pad.write(t1, { text: "a" }).deliveredTo).toEqual(["t2"]);
		expect(pad.write({ kind: "user" }, { text: "b", to: ["t1"] }).deliveredTo).toEqual(["t1"]);
		off2();
		expect(pad.write({ kind: "main" }, { text: "c" }).deliveredTo).toEqual(["t1"]);
		expect(got).toEqual({ t1: [2, 3], t2: [1], t3: [] });
		expect(events).toEqual([["t2"], ["t1"], ["t1"]]);
	});

	it("keeps going when a subscriber throws", () => {
		const pad = new Scratchpad();
		pad.subscribe("t2", () => {
			throw new Error("boom");
		});
		pad.subscribe("t3", () => true);
		expect(pad.write(t1, { text: "x" }).deliveredTo).toEqual(["t3"]);
	});

	it("restores entries and cursors, and clears everything", () => {
		const pad = new Scratchpad();
		const entries: ScratchpadEntry[] = [
			{ seq: 2, at: 2, author: t2, text: "second" },
			{ seq: 1, at: 1, author: t1, text: "first" },
			{ seq: 2, at: 2, author: t2, text: "second" },
		];
		pad.restore(entries, { t1: 1 });
		expect(pad.read().map((e) => e.seq)).toEqual([1, 2]);
		expect(pad.unread("t1").map((e) => e.seq)).toEqual([2]);
		expect(pad.write(t1, { text: "third" }).entry.seq).toBe(3);
		pad.subscribe("t2", () => true);
		pad.clear();
		expect(pad.size).toBe(0);
		expect(pad.write(t1, { text: "again" }).deliveredTo).toEqual([]);
	});

	it("names readers and matches addressees", () => {
		expect(readerOf(t1)).toBe("t1");
		expect(readerOf({ kind: "main" })).toBe("main");
		expect(isFor({ seq: 1, at: 0, author: t1, text: "x", to: ["t2"] }, "t3")).toBe(false);
		expect(isFor({ seq: 1, at: 0, author: t1, text: "x" }, "t3")).toBe(true);
	});
});

describe("scratchpad formatting", () => {
	it("formats one entry and a digest that keeps the newest entries", () => {
		const entry: ScratchpadEntry = { seq: 7, at: 0, author: t1, text: "GET /users", topic: "api", to: ["t2"] };
		expect(formatNote(entry)).toBe('#7 t1 "Build the API" → t2 [api]: GET /users');
		expect(formatNote({ seq: 1, at: 0, author: { kind: "user" }, text: "hi" })).toBe("#1 user: hi");
		const many = Array.from({ length: 5 }, (_, i) => ({ seq: i + 1, at: 0, author: t2, text: `note ${i + 1}` }));
		const digest = notesDigest(many, 2);
		expect(digest.split("\n")).toEqual([
			"(3 older entries left out: use scratchpad_read)",
			'#4 t2 "Write the client": note 4',
			'#5 t2 "Write the client": note 5',
		]);
		expect(notesDigest(many, 40, 60).split("\n")[0]).toMatch(/older entr/);
	});
});

/** The extension on a stand-in for pi: its tools and event handlers, called by hand. */
function mount(pad: Scratchpad, author: ScratchpadAuthor, options: Parameters<typeof scratchpadExtension>[2] = {}) {
	type Tool = {
		name: string;
		promptGuidelines?: string[];
		execute(id: string, params: object): Promise<{ content: { text: string }[] }>;
	};
	const tools = new Map<string, Tool>();
	const handlers = new Map<string, ((event: unknown) => unknown)[]>();
	const sent: { content: string; details: { seqs: number[] } }[] = [];
	const pi = {
		registerTool: (tool: Tool) => tools.set(tool.name, tool),
		on: (name: string, handler: (event: unknown) => unknown) => {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		sendMessage: (message: (typeof sent)[number]) => sent.push(message),
	};
	scratchpadExtension(pad, author, options)(pi as unknown as ExtensionAPI);
	return {
		sent,
		guidelines: (tool: string) => tools.get(tool)!.promptGuidelines?.join("\n") ?? "",
		fire: (name: string, event: unknown = {}) => (handlers.get(name) ?? []).map((h) => h(event)),
		run: async (tool: string, params: object = {}) => (await tools.get(tool)!.execute("id", params)).content[0]!.text,
	};
}

describe("scratchpad extension", () => {
	it("limits how often a task writes, over time and across runs", async () => {
		vi.useFakeTimers();
		try {
			const pad = new Scratchpad();
			const task = mount(pad, t1);
			for (let i = 0; i < SCRATCHPAD_WRITES_MAX; i++) await task.run("scratchpad_write", { text: `note ${i}` });
			await expect(task.run("scratchpad_write", { text: "one more" })).rejects.toThrow(/limit reached/);
			// A new run (also a retry or a queued message inside one) does not reset the count.
			task.fire("agent_start");
			await expect(task.run("scratchpad_write", { text: "one more" })).rejects.toThrow(/limit reached/);
			// A long-running watcher can go on later.
			vi.advanceTimersByTime(SCRATCHPAD_WRITES_WINDOW_MS + 1);
			expect(await task.run("scratchpad_write", { text: "later" })).toContain("saved");
			// The main agent is not limited.
			const main = mount(pad, { kind: "main" });
			for (let i = 0; i <= SCRATCHPAD_WRITES_MAX; i++) await main.run("scratchpad_write", { text: `rule ${i}` });
		} finally {
			vi.useRealTimers();
		}
	});

	it("a filtered read leaves older unread entries unread", async () => {
		const pad = new Scratchpad();
		pad.write(t1, { text: "first", topic: "api" });
		pad.write(t1, { text: "second", topic: "db" });
		pad.write(t1, { text: "third" });
		const main = mount(pad, { kind: "main" });
		expect(await main.run("scratchpad_read", { topic: "db" })).toContain("second");
		expect(await main.run("scratchpad_read", { limit: 1 })).toContain("third");
		expect(await main.run("scratchpad_read", { since: 2 })).toContain("third");
		expect(pad.unread("main").map((e) => e.seq)).toEqual([1, 2, 3]);
		await main.run("scratchpad_read", { limit: 2 });
		expect(pad.unread("main").map((e) => e.seq)).toEqual([1, 2, 3]);
		await main.run("scratchpad_read");
		expect(pad.unread("main")).toEqual([]);
	});

	it("delivers unread entries after a turn with tool calls, and only then", () => {
		const pad = new Scratchpad();
		const seen: number[] = [];
		const task = mount(pad, t2, { push: true, onDelivered: (entries) => seen.push(...entries.map((e) => e.seq)) });
		expect(pad.write(t1, { text: "too early" }).deliveredTo).toEqual([]);
		task.fire("before_agent_start");
		expect(seen).toEqual([1]);
		expect(pad.write(t1, { text: "while it works" }).deliveredTo).toEqual(["t2"]);
		pad.write(t2, { text: "its own entry" });
		// The final answer: nothing is sent, the entry stays unread.
		task.fire("turn_end", { toolResults: [] });
		expect(task.sent).toHaveLength(0);
		task.fire("turn_end", { toolResults: [{}] });
		expect(task.sent).toHaveLength(1);
		expect(task.sent[0]!.content).toContain("#2 t1");
		expect(task.sent[0]!.content).not.toContain("its own entry");
		expect(task.sent[0]!.details.seqs).toEqual([2]);
		task.fire("turn_end", { toolResults: [{}] });
		expect(task.sent).toHaveLength(1);
		task.fire("agent_settled");
		expect(pad.write(t1, { text: "after the run" }).deliveredTo).toEqual([]);
		task.fire("session_shutdown");
	});

	it("gives tasks and the main agent their own rules", () => {
		const pad = new Scratchpad();
		expect(mount(pad, t1).guidelines("scratchpad_write")).toContain('`to: ["main"]`');
		const main = mount(pad, { kind: "main" }).guidelines("scratchpad_write");
		expect(main).toContain("task_steer");
		expect(main).not.toContain("final report");
	});
});
