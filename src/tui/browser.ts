/**
 * Task browser: an overlay that lists tasks and shows a task's live transcript.
 *
 * List:       ↑↓ select · enter open · s steer · c cancel · n scratchpad · esc close
 * Transcript: ↑↓ pgup pgdn scroll · end follow · s steer · c cancel · esc back
 * Scratchpad: ↑↓ pgup pgdn scroll · w write · esc back
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	CURSOR_MARKER,
	decodePrintableKey,
	type Focusable,
	matchesKey,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	elapsed,
	formatCost,
	formatDuration,
	formatTokens,
	noteAuthor,
	oneLine,
	statusIcon,
	usageLine,
} from "../core/format.ts";
import type { Scratchpad } from "../core/scratchpad.ts";
import type { Task, TranscriptEntry } from "../core/types.ts";
import { isActive, type TaskManager } from "../sdk/task-manager.ts";
import { statusColor } from "./renderers.ts";

type View = { kind: "list" } | { kind: "detail"; id: string } | { kind: "notes" };

/** Renders transcript entries as styled, wrapped lines. Exported for tests. */
export function transcriptLines(entries: readonly TranscriptEntry[], width: number, theme: Theme): string[] {
	const out: string[] = [];
	const push = (text: string, style: (s: string) => string, prefix = "") => {
		const indent = " ".repeat(visibleWidth(prefix));
		wrapTextWithAnsi(text, Math.max(10, width - indent.length)).forEach((line, i) => {
			out.push((i === 0 ? prefix : indent) + style(line));
		});
	};
	for (const e of entries) {
		switch (e.kind) {
			case "prompt":
				out.push(theme.fg("accent", theme.bold("▸ task")));
				push(e.text, (s) => theme.fg("muted", s), "  ");
				break;
			case "steer":
			case "continue":
				out.push(theme.fg("warning", theme.bold(e.kind === "steer" ? "▸ steered" : "▸ continued")));
				push(e.text, (s) => theme.fg("warning", s), "  ");
				break;
			case "assistant":
				push(e.text, (s) => theme.fg("text", s));
				break;
			case "tool":
				out.push(truncateToWidth(theme.fg("dim", `⚙ ${e.name} ${e.summary}`.trimEnd()), width));
				break;
			case "tool_result": {
				const first = oneLine(e.text, Math.max(10, width - 8));
				if (e.isError) out.push(truncateToWidth(theme.fg("error", `  ✗ ${first || "error"}`), width));
				else if (first) out.push(truncateToWidth(theme.fg("dim", `  ↳ ${first}`), width));
				break;
			}
			case "info":
				push(e.text, (s) => theme.fg("dim", s), "· ");
				break;
			case "note":
				push(e.text, (s) => theme.fg("accent", s), "✉ ");
				break;
			case "error":
				push(e.text, (s) => theme.fg("error", s), "! ");
				break;
		}
	}
	return out;
}

export class TaskBrowser implements Component, Focusable {
	focused = false;
	/** Page keys scroll the transcript, not pi's chat view. */
	capturesViewportInput = true;
	private view: View = { kind: "list" };
	private selected = 0;
	/** Lines scrolled up from the bottom of the transcript; 0 follows new output. */
	private scroll = 0;
	private input?: { text: string; cursor: number; mode: "steer" | "note" };
	private flash?: { text: string; until: number };
	private confirmCancel?: { id: string; until: number };
	private readonly timer: NodeJS.Timeout;
	private readonly onChange = () => this.tui.requestRender();

	constructor(
		private readonly tasks: TaskManager,
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly done: () => void,
		openId?: string,
		private readonly pad?: Scratchpad,
		openNotes = false,
	) {
		if (openId && tasks.get(openId)) this.view = { kind: "detail", id: tasks.get(openId)!.id };
		else if (openNotes && pad) this.view = { kind: "notes" };
		const list = tasks.list();
		this.selected = Math.max(
			0,
			list.findIndex((t) => isActive(t.status)),
		);
		tasks.on("update", this.onChange);
		tasks.on("transcript", this.onChange);
		pad?.on("entry", this.onChange);
		this.timer = setInterval(this.onChange, 1000);
		this.timer.unref?.();
	}

	invalidate(): void {
		// Nothing cached: every render reads the current task state.
	}

	dispose(): void {
		clearInterval(this.timer);
		this.tasks.off("update", this.onChange);
		this.tasks.off("transcript", this.onChange);
		this.pad?.off("entry", this.onChange);
	}

	private current(): Task | undefined {
		if (this.view.kind === "detail") return this.tasks.get(this.view.id);
		return this.tasks.list()[this.selected];
	}

	private say(text: string): void {
		this.flash = { text, until: Date.now() + 3000 };
	}

	handleInput(data: string): void {
		if (this.input) {
			this.handleTextInput(data);
			return;
		}
		const task = this.view.kind === "notes" ? undefined : this.current();
		if (matchesKey(data, "escape") || data === "q") {
			if (this.view.kind !== "list") {
				this.view = { kind: "list" };
				this.scroll = 0;
			} else {
				this.dispose();
				this.done();
			}
		} else if (data === "s" && task) {
			if (!isActive(task.status) && !this.tasks.canContinue(task.id)) {
				this.say(`${task.id} cannot be continued (session not saved)`);
			} else this.input = { text: "", cursor: 0, mode: "steer" };
		} else if (data === "n" && this.pad && this.view.kind !== "notes") {
			this.view = { kind: "notes" };
			this.scroll = 0;
		} else if (data === "w" && this.pad && this.view.kind === "notes") {
			this.input = { text: "", cursor: 0, mode: "note" };
		} else if (data === "c" && task) {
			if (!isActive(task.status)) this.say(`${task.id} is not running`);
			else if (this.confirmCancel?.id === task.id && this.confirmCancel.until > Date.now()) {
				this.confirmCancel = undefined;
				this.tasks.cancel(task.id, "user").catch((err: Error) => this.say(err.message));
				this.say(`cancelling ${task.id}…`);
			} else {
				this.confirmCancel = { id: task.id, until: Date.now() + 3000 };
				this.say(`press c again to cancel ${task.id}`);
			}
		} else if (this.view.kind === "list") {
			const count = this.tasks.list().length;
			if (matchesKey(data, "up")) this.selected = Math.max(0, this.selected - 1);
			else if (matchesKey(data, "down")) this.selected = Math.min(Math.max(0, count - 1), this.selected + 1);
			else if ((matchesKey(data, "return") || matchesKey(data, "right")) && task) {
				this.view = { kind: "detail", id: task.id };
				this.scroll = 0;
			}
		} else {
			const page = Math.max(1, this.bodyHeight() - 2);
			if (matchesKey(data, "up")) this.scroll += 1;
			else if (matchesKey(data, "down")) this.scroll = Math.max(0, this.scroll - 1);
			else if (matchesKey(data, "pageUp")) this.scroll += page;
			else if (matchesKey(data, "pageDown")) this.scroll = Math.max(0, this.scroll - page);
			else if (matchesKey(data, "home") || data === "g") this.scroll = Number.MAX_SAFE_INTEGER;
			else if (matchesKey(data, "end") || data === "G") this.scroll = 0;
			else if (matchesKey(data, "left")) this.view = { kind: "list" };
		}
		this.tui.requestRender();
	}

	private handleTextInput(data: string): void {
		const input = this.input!;
		const task = this.current();
		if (matchesKey(data, "escape")) this.input = undefined;
		else if (matchesKey(data, "return")) {
			const text = input.text.trim();
			this.input = undefined;
			if (text && input.mode === "note" && this.pad) {
				try {
					const { entry, deliveredTo } = this.pad.write({ kind: "user" }, { text });
					this.say(`#${entry.seq} saved${deliveredTo.length ? `, delivered to ${deliveredTo.join(", ")}` : ""}`);
				} catch (err) {
					this.say((err as Error).message);
				}
				this.scroll = 0;
			} else if (text && task) {
				this.tasks
					.steer(task.id, text, "user")
					.then(() => this.say(`sent to ${task.id}`))
					.catch((err: Error) => this.say(err.message));
				this.scroll = 0;
			}
		} else if (matchesKey(data, "backspace")) {
			if (input.cursor > 0) {
				input.text = input.text.slice(0, input.cursor - 1) + input.text.slice(input.cursor);
				input.cursor--;
			}
		} else if (matchesKey(data, "left")) input.cursor = Math.max(0, input.cursor - 1);
		else if (matchesKey(data, "right")) input.cursor = Math.min(input.text.length, input.cursor + 1);
		else {
			const printable = decodePrintableKey(data) ?? (data.length >= 1 && !data.startsWith("\x1b") ? data : undefined);
			if (printable) {
				const clean = printable.replace(/[\r\n]+/g, " ");
				input.text = input.text.slice(0, input.cursor) + clean + input.text.slice(input.cursor);
				input.cursor += clean.length;
			}
		}
		this.tui.requestRender();
	}

	private bodyHeight(): number {
		return Math.max(6, Math.floor(this.tui.terminal.rows * 0.8) - 6);
	}

	render(width: number): string[] {
		const th = this.theme;
		const w = Math.max(40, width);
		const inner = w - 4;
		const row = (content = "") => {
			const text = truncateToWidth(content, inner);
			return `${th.fg("border", "│")} ${text}${" ".repeat(Math.max(0, inner - visibleWidth(text)))} ${th.fg("border", "│")}`;
		};
		const top = (title: string, right: string) => {
			const t = ` ${title} `;
			const r = right ? ` ${right} ` : "";
			const fill = Math.max(0, w - 2 - visibleWidth(t) - visibleWidth(r) - 1);
			return (
				th.fg("border", "╭─") +
				th.fg("accent", th.bold(t)) +
				th.fg("border", "─".repeat(fill)) +
				th.fg("dim", r) +
				th.fg("border", "╮")
			);
		};
		const bottom = th.fg("border", `╰${"─".repeat(w - 2)}╯`);

		const lines: string[] = [];
		const body =
			this.view.kind === "list"
				? this.renderList(inner)
				: this.view.kind === "notes"
					? this.renderNotes(inner)
					: this.renderDetail(inner);
		const active = this.tasks.active();
		const running = active.filter((t) => t.status === "running").length;
		const summary = `${running} running${active.length - running ? ` · ${active.length - running} queued` : ""}`;
		lines.push(top(body.title, summary));
		for (const line of body.lines) lines.push(row(line));
		lines.push(row());
		lines.push(row(this.footer(inner)));
		lines.push(bottom);
		return lines;
	}

	private footer(width: number): string {
		const th = this.theme;
		if (this.input) {
			const task = this.current();
			const label =
				this.input.mode === "note"
					? th.fg("accent", "note for all tasks › ")
					: th.fg("warning", `${task && !isActive(task.status) ? "continue" : "steer"} ${task?.id ?? ""} › `);
			const before = this.input.text.slice(0, this.input.cursor);
			const after = this.input.text.slice(this.input.cursor);
			const cursor = this.focused ? CURSOR_MARKER : "";
			const text = `${label}${before}${cursor}\x1b[7m${after.slice(0, 1) || " "}\x1b[27m${after.slice(1)}`;
			return truncateToWidth(`${text}  ${th.fg("dim", "enter send · esc cancel")}`, width);
		}
		if (this.flash && this.flash.until > Date.now()) return th.fg("warning", this.flash.text);
		const notes = this.pad ? " · n scratchpad" : "";
		const keys =
			this.view.kind === "list"
				? `↑↓ select · enter open · s steer/continue · c cancel${notes} · esc close`
				: this.view.kind === "notes"
					? "↑↓ pgup pgdn scroll · end follow · w write · esc back"
					: "↑↓ pgup pgdn scroll · end follow · s steer/continue · c cancel · esc back";
		return th.fg("dim", keys);
	}

	private renderList(width: number): { title: string; lines: string[] } {
		const th = this.theme;
		const tasks = this.tasks.list();
		if (!tasks.length)
			return {
				title: "Background tasks",
				lines: ["", th.fg("dim", "No tasks yet. The main agent starts them with the delegate tool.")],
			};
		this.selected = Math.min(this.selected, tasks.length - 1);
		const height = this.bodyHeight();
		const perTask = 2;
		const visible = Math.max(1, Math.floor(height / perTask));
		const start = Math.max(0, Math.min(this.selected - Math.floor(visible / 2), tasks.length - visible));
		const now = Date.now();
		const lines: string[] = [];
		for (const task of tasks.slice(start, start + visible)) {
			const sel = tasks.indexOf(task) === this.selected;
			const color = statusColor(task.status);
			const agent = task.agent && task.agent !== "general" ? th.fg("muted", ` [${task.agent}]`) : "";
			const stats = [
				`${task.status} ${elapsed(task, now)}`,
				task.turns ? `${task.turns} turn${task.turns === 1 ? "" : "s"}` : "",
				task.turns ? `${formatTokens(task.usage.input)}/${formatTokens(task.usage.output)}` : "",
				formatCost(task.usage.cost),
			]
				.filter(Boolean)
				.join("  ");
			const head = `${sel ? th.fg("accent", "▶ ") : "  "}${th.fg(color, `${statusIcon(task.status)} ${task.id}`)}${agent} ${sel ? th.bold(task.title) : task.title}`;
			const pad = Math.max(1, width - visibleWidth(head) - visibleWidth(stats));
			lines.push(truncateToWidth(head + " ".repeat(pad) + th.fg("dim", stats), width));
			if (task.question) {
				lines.push(truncateToWidth(th.fg("warning", `     asks: ${oneLine(task.question.text, 200)}`), width));
				continue;
			}
			const sub = task.activity ?? task.error ?? (task.resultText ? oneLine(task.resultText, 200) : "");
			const model = task.modelLabel ? `${task.modelLabel}${sub ? " · " : ""}` : "";
			lines.push(truncateToWidth(th.fg("dim", `     ${model}${sub}`), width));
		}
		if (tasks.length > visible)
			lines.push(th.fg("dim", `  ${start + 1}-${Math.min(tasks.length, start + visible)} of ${tasks.length}`));
		return { title: "Background tasks", lines };
	}

	private renderDetail(width: number): { title: string; lines: string[] } {
		const th = this.theme;
		const task = this.current();
		if (!task) {
			this.view = { kind: "list" };
			return this.renderList(width);
		}
		const header = [
			`${th.fg(statusColor(task.status), `${statusIcon(task.status)} ${task.status}`)} ${th.fg("dim", elapsed(task))}${task.agent ? th.fg("muted", ` · ${task.agent}`) : ""}${task.modelLabel ? th.fg("muted", ` · ${task.modelLabel}`) : ""}`,
			th.fg("dim", usageLine(task)),
		];
		if (task.worktree)
			header.push(
				th.fg("dim", `branch ${task.worktree.branch}${task.worktree.removed ? "" : ` · ${task.worktree.path}`}`),
			);
		if (task.question) {
			const { seq, to, text } = task.question;
			const asks = `asks ${to.join(", ")} (#${seq}): ${text}`;
			for (const line of wrapTextWithAnsi(asks, width).slice(0, 4)) header.push(th.fg("warning", line));
		}
		header.push(th.fg("borderMuted", "─".repeat(width)));

		const entries = this.tasks.transcript(task.id);
		const all = transcriptLines(entries, width, th);
		// A tool call still running is the last entry: mark it instead of repeating it.
		if (task.status === "running") {
			if (entries.at(-1)?.kind === "tool")
				all[all.length - 1] = th.fg("accent", `◐${(all.at(-1) ?? "").replace(/^.*?⚙/, "")}`);
			else if (task.activity) all.push(th.fg("accent", `◐ ${oneLine(task.activity, width - 2)}`));
		}
		const height = Math.max(3, this.bodyHeight() - header.length);
		const maxScroll = Math.max(0, all.length - height);
		this.scroll = Math.min(this.scroll, maxScroll);
		const end = all.length - this.scroll;
		const shown = all.slice(Math.max(0, end - height), end);
		const lines = [...header, ...shown];
		if (this.scroll > 0) lines.push(th.fg("dim", `↓ ${this.scroll} more lines (end to follow)`));
		return { title: `${task.id} · ${oneLine(task.title, 50)}`, lines };
	}

	private renderNotes(width: number): { title: string; lines: string[] } {
		const th = this.theme;
		const entries = this.pad?.read() ?? [];
		const now = Date.now();
		const all: string[] = [];
		if (!entries.length) {
			all.push(
				"",
				th.fg("dim", "No entries yet. Subagents share notes here with scratchpad_write; press w to write one."),
			);
		}
		for (const e of entries) {
			const to = e.to?.length ? th.fg("muted", ` → ${e.to.join(", ")}`) : "";
			const topic = e.topic ? th.fg("muted", ` [${e.topic}]`) : "";
			const age = th.fg("dim", ` · ${formatDuration(now - e.at)} ago`);
			all.push(truncateToWidth(`${th.fg("accent", `#${e.seq} ${noteAuthor(e.author)}`)}${to}${topic}${age}`, width));
			for (const line of wrapTextWithAnsi(e.text, Math.max(10, width - 2))) all.push(`  ${line}`);
		}
		const height = Math.max(3, this.bodyHeight());
		const maxScroll = Math.max(0, all.length - height);
		this.scroll = Math.min(this.scroll, maxScroll);
		const end = all.length - this.scroll;
		const lines = all.slice(Math.max(0, end - height), end);
		if (this.scroll > 0) lines.push(th.fg("dim", `↓ ${this.scroll} more lines (end to follow)`));
		return { title: `Scratchpad · ${entries.length} entr${entries.length === 1 ? "y" : "ies"}`, lines };
	}
}
