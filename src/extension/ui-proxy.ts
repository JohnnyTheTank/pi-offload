/**
 * The UI a subagent's extensions see. Dialogs (permission prompts, MCP sign-in, questions) are
 * forwarded to the user one at a time, labelled with the task. Everything that would change the
 * main screen (widgets, status, editor, footer) is ignored: the subagent does not own the screen.
 */
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Task } from "../core/types.ts";

/** Serializes dialogs across all subagents so prompts never overlap. */
export class DialogQueue {
	private tail: Promise<unknown> = Promise.resolve();

	run<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.tail.then(fn, fn);
		this.tail = next.catch(() => undefined);
		return next;
	}
}

export function createSubagentUi(
	task: Readonly<Task>,
	getParent: () => ExtensionUIContext | undefined,
	queue: DialogQueue,
): ExtensionUIContext {
	const label = (title: string) => `[${task.id} ${task.title}] ${title}`;
	const parent = () => getParent();
	const noop = () => {};
	const ui: ExtensionUIContext = {
		select: (title, options, opts) =>
			queue.run(async () => (await parent()?.select(label(title), options, opts)) ?? undefined),
		confirm: (title, message, opts) =>
			queue.run(async () => (await parent()?.confirm(label(title), message, opts)) ?? false),
		input: (title, placeholder, opts) =>
			queue.run(async () => (await parent()?.input(label(title), placeholder, opts)) ?? undefined),
		editor: (title, prefill) => queue.run(async () => (await parent()?.editor(label(title), prefill)) ?? undefined),
		notify: (message, type) => parent()?.notify(label(message), type),
		onTerminalInput: () => noop,
		setStatus: noop,
		setWorkingMessage: noop,
		setWorkingVisible: noop,
		setWorkingIndicator: noop,
		setHiddenThinkingLabel: noop,
		setWidget: noop,
		setFooter: noop,
		setHeader: noop,
		setTitle: noop,
		custom: async () => undefined as never,
		pasteToEditor: noop,
		setEditorText: noop,
		getEditorText: () => "",
		addAutocompleteProvider: noop,
		setEditorComponent: noop,
		getEditorComponent: () => undefined,
		get theme(): Theme {
			return parent()!.theme;
		},
		getAllThemes: () => parent()?.getAllThemes() ?? [],
		getTheme: (name) => parent()?.getTheme(name),
		setTheme: () => ({ success: false, error: "Subagents cannot change the theme" }),
		getToolsExpanded: () => false,
		setToolsExpanded: noop,
	};
	return ui;
}
