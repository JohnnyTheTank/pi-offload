import { describe, expect, it } from "vitest";
import { formatNote, notesDigest } from "../src/core/format.ts";
import { isFor, readerOf, Scratchpad, ScratchpadError } from "../src/core/scratchpad.ts";
import type { ScratchpadAuthor, ScratchpadEntry } from "../src/core/types.ts";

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
