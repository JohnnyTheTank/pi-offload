import type { Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { Scratchpad } from "../src/core/scratchpad.ts";
import { TaskManager } from "../src/sdk/task-manager.ts";
import type { SubagentEvent, SubagentHandle } from "../src/sdk/types.ts";
import { TaskBrowser, transcriptLines } from "../src/tui/browser.ts";

const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s } as unknown as Theme;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI escapes
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m|\x1b_[^\x07]*\x07/g, "");

function setup() {
	const handles = new Map<string, { emit: (e: SubagentEvent) => void; steers: string[]; aborted: number }>();
	const tasks = new TaskManager({
		createSession: async (task, _spec, emit) => {
			const h = { emit, steers: [] as string[], aborted: 0 };
			handles.set(task.id, h);
			const handle: SubagentHandle = {
				prompt: async () => {},
				steer: async (t) => void h.steers.push(t),
				abort: async () => {
					h.aborted++;
					emit({ type: "settled", aborted: true });
				},
				dispose: () => {},
			};
			return handle;
		},
	});
	const tui = { requestRender: vi.fn(), terminal: { rows: 40 } } as unknown as TUI;
	const done = vi.fn();
	return { tasks, tui, done, handles };
}

const press = (b: TaskBrowser, ...keys: string[]) => {
	for (const k of keys) b.handleInput(k);
};

describe("task browser", () => {
	it("shows what a task asks, in the list and in its detail", async () => {
		const { tasks, tui, done, handles } = setup();
		tasks.start({ title: "Format", prompt: "format the code", cwd: "/r" });
		await vi.waitFor(() => expect(handles.size).toBe(1));
		tasks.ask("t1", { seq: 3, text: "Tabs or spaces?", to: ["main"] });
		const browser = new TaskBrowser(tasks, tui, theme, done);
		expect(browser.render(100).map(strip).join("\n")).toContain("asks: Tabs or spaces?");
		press(browser, "\r");
		expect(browser.render(100).map(strip).join("\n")).toContain("asks main (#3): Tabs or spaces?");
		browser.dispose();
		await tasks.shutdown();
	});

	it("lists tasks, opens a transcript, steers and cancels from the keyboard", async () => {
		const { tasks, tui, done, handles } = setup();
		tasks.start({ title: "Refactor parser", prompt: "refactor the parser", cwd: "/r", agent: "scout" });
		tasks.start({ title: "Write docs", prompt: "docs", cwd: "/r" });
		await vi.waitFor(() => expect(handles.size).toBe(2));
		handles.get("t1")!.emit({ type: "tool_start", name: "grep", summary: "parse(" });
		handles.get("t1")!.emit({ type: "tool_end", name: "grep", isError: false, text: "src/parser.ts:12" });
		handles.get("t1")!.emit({ type: "turn", text: "Found the parser entry point." });

		const browser = new TaskBrowser(tasks, tui, theme, done);
		const list = browser.render(100).map(strip);
		expect(list.every((l) => visibleWidth(l) <= 100)).toBe(true);
		expect(list.join("\n")).toContain("t1 [scout] Refactor parser");
		expect(list.join("\n")).toContain("t2 Write docs");
		expect(list[0]).toContain("2 running");

		press(browser, "\r"); // open t1
		const detail = browser.render(100).map(strip).join("\n");
		expect(detail).toContain("t1 · Refactor parser");
		expect(detail).toContain("▸ task");
		expect(detail).toContain("⚙ grep parse(");
		expect(detail).toContain("Found the parser entry point.");

		press(browser, "s", "u", "s", "e", " ", "A", "S", "T", "\r");
		await vi.waitFor(() => expect(handles.get("t1")!.steers).toEqual(["use AST"]));
		expect(tasks.get("t1")!.steers).toEqual(["use AST"]);

		press(browser, "c");
		expect(browser.render(100).map(strip).join("\n")).toContain("press c again to cancel t1");
		press(browser, "c");
		await vi.waitFor(() => expect(tasks.get("t1")!.status).toBe("cancelled"));

		press(browser, "\x1b"); // back to the list
		press(browser, "\x1b"); // close
		expect(done).toHaveBeenCalledOnce();
		await tasks.shutdown();
	});

	it("shows an empty state and keeps lines within narrow widths", () => {
		const { tasks, tui, done } = setup();
		const browser = new TaskBrowser(tasks, tui, theme, done);
		const lines = browser.render(40).map(strip);
		expect(lines.join("\n")).toContain("No tasks yet");
		expect(lines.every((l) => visibleWidth(l) <= 40)).toBe(true);
		browser.dispose();
	});

	it("shows the scratchpad and writes to it as the user", async () => {
		const { tasks, tui, done, handles } = setup();
		const pad = new Scratchpad();
		tasks.start({ title: "API", prompt: "api", cwd: "/r" });
		await vi.waitFor(() => expect(handles.size).toBe(1));
		pad.write({ kind: "task", id: "t1", title: "API" }, { text: "GET /users returns a list", topic: "api" });

		const browser = new TaskBrowser(tasks, tui, theme, done, undefined, pad);
		expect(browser.render(100).map(strip).join("\n")).toContain("n scratchpad");
		press(browser, "n");
		let view = browser.render(100).map(strip).join("\n");
		expect(view).toContain("Scratchpad · 1 entry");
		expect(view).toContain('#1 t1 "API" [api]');
		expect(view).toContain("GET /users returns a list");
		expect(view).toContain("w write");

		pad.subscribe("t1", () => true);
		press(browser, "w", ..."ship it".split(""), "\r");
		expect(pad.read().at(-1)).toMatchObject({ seq: 2, author: { kind: "user" }, text: "ship it" });
		view = browser.render(100).map(strip).join("\n");
		expect(view).toContain("#2 saved, delivered to t1");
		expect(view).toContain("#2 user");

		press(browser, "w", "\x1b"); // abandon an entry
		expect(pad.size).toBe(2);
		press(browser, "\x1b");
		expect(browser.render(100).map(strip).join("\n")).toContain("Background tasks");
		browser.dispose();

		const direct = new TaskBrowser(tasks, tui, theme, done, undefined, pad, true);
		expect(
			direct
				.render(60)
				.map(strip)
				.every((l) => visibleWidth(l) <= 60),
		).toBe(true);
		expect(direct.render(60).map(strip)[0]).toContain("Scratchpad");
		direct.dispose();
		await tasks.shutdown();
	});

	it("indents wrapped transcript lines under their marker", () => {
		const lines = transcriptLines([{ kind: "info", text: "worktree /a/very/long/path/that/wraps", at: 0 }], 20, theme);
		expect(lines.length).toBeGreaterThan(1);
		expect(lines[0]).toMatch(/^· /);
		for (const line of lines.slice(1)) expect(line).toMatch(/^ {2}\S/);
	});
});
