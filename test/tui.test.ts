import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { TaskManager } from "../src/sdk/task-manager.ts";
import type { SubagentHandle } from "../src/sdk/types.ts";
import { registerMessageRenderers, statusColor, toolRenderers } from "../src/tui/renderers.ts";
import { attachWidget } from "../src/tui/widget.ts";

const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s } as unknown as Theme;
const render = (c: { render(w: number): readonly string[] }) => c.render(80).join("\n").trimEnd();

describe("tool renderers", () => {
	it("renders calls", () => {
		const d = toolRenderers("delegate");
		expect(render(d.renderCall({ title: "Fix tests", agent: "scout", isolation: "worktree" }, theme))).toContain(
			"delegate [scout] Fix tests (worktree)",
		);
		expect(render(toolRenderers("task_status").renderCall({}, theme))).toContain("task status all");
		expect(render(toolRenderers("task_steer").renderCall({ id: "t1", message: "go" }, theme))).toContain(
			"steer t1: go",
		);
		expect(render(toolRenderers("task_cancel").renderCall({ id: "t2" }, theme))).toContain("cancel t2");
	});

	it("shows a started task in one line, without what the text tells the model", () => {
		const r = toolRenderers("delegate");
		const result = {
			content: [{ type: "text", text: "Task t1 started. Tell the user briefly and end your turn; do not wait." }],
			details: { id: "t1", status: "running", model: "faux/brain:low", verify: "npm test" },
		};
		expect(render(r.renderResult(result, { expanded: false }, theme))).toBe(
			"t1 started · faux/brain:low · verify: npm test",
		);
		expect(render(r.renderResult(result, { expanded: true }, theme))).toContain("Tell the user briefly");
		const queued = { ...result, details: { id: "t2", status: "queued" } };
		expect(render(r.renderResult(queued, { expanded: false }, theme))).toBe("t2 queued");
		// An error has no details: show its text.
		const failed = { content: [{ type: "text", text: 'Unknown agent "x"' }] };
		expect(render(r.renderResult(failed, { expanded: false }, theme))).toBe('Unknown agent "x"');
	});

	it("collapses long status output unless expanded", () => {
		const r = toolRenderers("task_status");
		const result = { content: [{ type: "text", text: Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n") }] };
		expect(render(r.renderResult(result, { expanded: false }, theme))).toContain("… 4 more lines");
		expect(render(r.renderResult(result, { expanded: true }, theme))).toContain("line 9");
	});

	it("renders result messages with a coloured headline and a fold", () => {
		type Renderer = (...a: unknown[]) => { render(w: number): string[] };
		const renderers: Record<string, Renderer> = {};
		registerMessageRenderers({
			registerMessageRenderer: (type: string, fn: Renderer) => {
				renderers[type] = fn;
			},
		} as never);
		const renderer = renderers["offload-result"];
		const content = `[offload] Task t1 "x" done\n${Array.from({ length: 12 }, (_, i) => `r${i}`).join("\n")}`;
		const msg = { content, details: { tasks: [{ id: "t1", title: "x", status: "done" }] } };
		const opts = { expanded: false, outputPad: 0, keyHint: () => "ctrl+o" };
		const out = render(renderer!(msg, opts, theme));
		expect(out).toContain('[offload] Task t1 "x" done');
		expect(out).toContain("… 4 more lines (ctrl+o)");
		const report = {
			content:
				'[scratchpad] A report from running background tasks (information):\n#3 t1 "Watch" → main: ERROR in line 5',
		};
		const shown = render(renderers["offload-scratchpad"]!(report, opts, theme));
		expect(shown).toContain("✉ scratchpad");
		expect(shown).toContain('#3 t1 "Watch" → main: ERROR in line 5');
		expect(shown).not.toContain("information");
		expect(statusColor("failed")).toBe("error");
		expect(statusColor("interrupted")).toBe("warning");
	});
});

describe("widget", () => {
	it("shows active tasks and clears when idle or stopped", async () => {
		const handles: SubagentHandle[] = [];
		const tasks = new TaskManager({
			maxConcurrent: 1,
			createSession: async (_t, _s, emit) => {
				const h: SubagentHandle = {
					prompt: async () => {},
					steer: async () => {},
					abort: async () => emit({ type: "settled", aborted: true }),
					dispose: () => {},
				};
				handles.push(h);
				return h;
			},
		});
		const setWidget = vi.fn();
		const setStatus = vi.fn();
		const ctx = { ui: { setWidget, setStatus, theme } } as unknown as ExtensionContext;
		const stop = attachWidget(ctx, tasks, { shortcut: "alt+o" });
		expect(setWidget).toHaveBeenLastCalledWith("pi-offload", undefined);

		tasks.start({ title: "A", prompt: "a", cwd: "/" });
		tasks.start({ title: "B", prompt: "b", cwd: "/" });
		const lines = setWidget.mock.lastCall?.[1] as string[];
		expect(lines.join("\n")).toContain("t1 A");
		expect(lines.at(-1)).toContain("/tasks (alt+o)");
		expect(setStatus).toHaveBeenLastCalledWith("pi-offload", "⚙ 1 running, 1 queued");

		await tasks.cancelAll("user");
		expect(setWidget).toHaveBeenLastCalledWith("pi-offload", undefined);

		setWidget.mockImplementation(() => {
			throw new Error("stale");
		});
		expect(() => tasks.start({ title: "C", prompt: "c", cwd: "/" })).not.toThrow();
		stop();
		await tasks.shutdown();
	});
});
