/**
 * The side panel: the background tasks (a list, and the selected task's live transcript with
 * steer, continue and cancel) and the scratchpad the tasks share. Both call pi-offload directly
 * through the server, without the main agent in between.
 */
import {
	ArrowLeftIcon,
	EyeIcon,
	GitBranchIcon,
	Loader2Icon,
	SquareIcon,
	StickyNoteIcon,
	WrenchIcon,
} from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { authorLabel, unseenCount } from "@/lib/notes";
import { cn } from "@/lib/utils";
import { selectTask, showError, showPanel, useStore, writeNote } from "@/store";
import type { ScratchpadEntry, TaskView, TranscriptEntry } from "../../../server/protocol.ts";
import { activityLine, elapsed, isActive, StatusBadge, usageLine, useNow } from "./status.tsx";

export function TaskPanel() {
	const selected = useStore((s) => (s.selected ? s.tasks[s.selected] : undefined));
	const panel = useStore((s) => s.panel);

	return (
		<aside className="bg-muted/30 flex h-full min-h-0 flex-col border-s">
			{selected ? (
				<TaskDetail task={selected} />
			) : (
				<>
					<PanelTabs />
					{panel === "scratchpad" ? <Scratchpad /> : <TaskList />}
				</>
			)}
		</aside>
	);
}

function PanelTabs() {
	const panel = useStore((s) => s.panel);
	const tasks = useStore((s) => s.tasks);
	const notes = useStore((s) => s.notes);
	const unseen = useStore((s) => unseenCount(s.notes, s.notesSeen));
	const list = Object.values(tasks);
	const tab = (id: "tasks" | "scratchpad", label: string, extra: ReactNode) => (
		<button
			type="button"
			role="tab"
			aria-selected={panel === id}
			onClick={() => showPanel(id)}
			className={cn(
				"focus-visible:ring-ring/50 flex items-center gap-1.5 rounded-md px-2.5 py-1 text-sm outline-none focus-visible:ring-2",
				panel === id ? "bg-background font-semibold shadow-sm" : "text-muted-foreground hover:text-foreground",
			)}
		>
			{label}
			{extra}
		</button>
	);
	return (
		<div role="tablist" className="flex items-center gap-1 px-3 pt-3 pb-2">
			{tab(
				"tasks",
				"Background tasks",
				<span className="text-muted-foreground text-xs font-normal">
					{list.filter((t) => isActive(t.status)).length}/{list.length}
				</span>,
			)}
			{tab(
				"scratchpad",
				"Scratchpad",
				unseen > 0 ? (
					<span className="rounded-full bg-amber-500 px-1.5 text-[11px] font-medium text-white">
						{unseen}
						<span className="sr-only"> new</span>
					</span>
				) : (
					<span className="text-muted-foreground text-xs font-normal">{notes.length || ""}</span>
				),
			)}
		</div>
	);
}

function TaskList() {
	const tasks = useStore((s) => s.tasks);
	const list = Object.values(tasks).sort((a, b) => a.createdAt - b.createdAt);
	return (
		<div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
			{list.length === 0 ? (
				<p className="text-muted-foreground px-2 py-6 text-sm leading-relaxed">
					No tasks yet. When the main agent calls <code className="text-xs">delegate</code>, each subagent shows up
					here. Open one to watch it work, steer it or cancel it.
				</p>
			) : (
				<ul className="flex flex-col gap-1">
					{list.map((t) => (
						<TaskRow key={t.id} task={t} />
					))}
				</ul>
			)}
		</div>
	);
}

/** The shared scratchpad: every entry, live, and a form to post a note to all tasks. */
function Scratchpad() {
	const notes = useStore((s) => s.notes);
	const ref = useRef<HTMLDivElement>(null);
	const stick = useRef(true);
	const now = useNow(notes.length > 0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: scroll when entries arrive
	useEffect(() => {
		const el = ref.current;
		if (el && stick.current) el.scrollTop = el.scrollHeight;
	}, [notes.length]);

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div
				ref={ref}
				onScroll={(e) => {
					const el = e.currentTarget;
					stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
				}}
				className="min-h-0 flex-1 overflow-y-auto px-3 pb-3"
			>
				{notes.length === 0 ? (
					<p className="text-muted-foreground px-1 py-4 text-sm leading-relaxed">
						Tasks post what the others need here: an interface, a decision, the files they edit. Running tasks get each
						new entry before their next step. Post a note below to tell all of them something.
					</p>
				) : (
					<ol className="flex flex-col gap-2">
						{notes.map((n) => (
							<NoteItem key={n.seq} note={n} now={now} />
						))}
					</ol>
				)}
			</div>
			<NoteForm />
		</div>
	);
}

function NoteItem({ note, now }: { note: ScratchpadEntry; now: number }) {
	return (
		<li
			className={cn(
				"bg-background rounded-lg border px-2.5 py-2 text-xs",
				note.author.kind === "user" && "border-amber-500/40",
			)}
		>
			<div className="text-muted-foreground mb-1 flex flex-wrap items-center gap-x-1.5">
				<span className="font-mono">#{note.seq}</span>
				<span className="text-foreground font-medium">{authorLabel(note.author)}</span>
				{note.to?.length ? <span>→ {note.to.join(", ")}</span> : null}
				{note.topic && <span className="bg-muted rounded px-1 font-mono">{note.topic}</span>}
				<span className="ms-auto tabular-nums">{ago(now - note.at)}</span>
			</div>
			<div className="text-sm leading-relaxed whitespace-pre-wrap">{note.text}</div>
		</li>
	);
}

function ago(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s ago`;
	const m = Math.round(s / 60);
	return m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`;
}

function NoteForm() {
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const [sent, setSent] = useState<string>();

	const submit = async (e?: FormEvent) => {
		e?.preventDefault();
		if (!text.trim() || busy) return;
		setBusy(true);
		const deliveredTo = await writeNote(text.trim());
		setBusy(false);
		if (!deliveredTo) return;
		setText("");
		setSent(
			deliveredTo.length
				? `Delivered to ${deliveredTo.join(", ")}.`
				: "No task is running. Tasks see it when they start or continue.",
		);
	};

	return (
		<form onSubmit={submit} className="border-t p-3">
			<Textarea
				value={text}
				onChange={(e) => {
					setText(e.target.value);
					setSent(undefined);
				}}
				onKeyDown={(e) => {
					if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
						e.preventDefault();
						void submit();
					}
				}}
				maxLength={2000}
				placeholder="Post a note to all tasks, e.g. “use pnpm, not npm”"
				className="bg-background max-h-40 min-h-16 resize-none text-sm"
				aria-label="Scratchpad note"
			/>
			<div className="mt-2 flex items-center justify-between gap-2">
				<span className="text-muted-foreground text-xs" aria-live="polite">
					{sent ?? "Running tasks read it before their next step. It does not wake finished tasks."}
				</span>
				<Button type="submit" size="sm" disabled={busy || !text.trim()}>
					Post
				</Button>
			</div>
		</form>
	);
}

function TaskRow({ task }: { task: TaskView }) {
	const now = useNow(isActive(task.status));
	return (
		<li>
			<button
				type="button"
				onClick={() => selectTask(task.id)}
				className="hover:bg-background focus-visible:ring-ring/50 flex w-full flex-col gap-1 rounded-lg px-2 py-2 text-start outline-none focus-visible:ring-2"
			>
				<span className="flex w-full items-center gap-2">
					<span className="text-muted-foreground font-mono text-xs">{task.id}</span>
					<span className="min-w-0 flex-1 truncate text-sm font-medium">{task.title}</span>
					<StatusBadge status={task.status} />
				</span>
				<span className="text-muted-foreground flex w-full items-center gap-2 text-xs">
					{task.waiting && <EyeIcon className="size-3 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden />}
					<span className="min-w-0 flex-1 truncate">
						{isActive(task.status) ? activityLine(task) : task.error || usageLine(task)}
					</span>
					{task.agent && task.agent !== "general" && <span>{task.agent}</span>}
					<span className="font-mono tabular-nums">{elapsed(task, now)}</span>
				</span>
			</button>
		</li>
	);
}

function TaskDetail({ task }: { task: TaskView }) {
	const transcript = useStore((s) => s.transcripts[task.id]);
	const now = useNow(isActive(task.status));
	const active = isActive(task.status);

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="border-b px-3 pt-3 pb-3">
				<div className="flex items-center gap-2">
					<Button variant="ghost" size="icon" className="size-7" onClick={() => selectTask(undefined)}>
						<ArrowLeftIcon />
						<span className="sr-only">All tasks</span>
					</Button>
					<span className="text-muted-foreground font-mono text-xs">{task.id}</span>
					<h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{task.title}</h2>
					<StatusBadge status={task.status} />
				</div>
				<dl className="text-muted-foreground mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 ps-9 text-xs">
					<dt>agent</dt>
					<dd className="truncate">{task.agent ?? "general"}</dd>
					<dt>model</dt>
					<dd className="truncate">{task.modelLabel ?? "default"}</dd>
					<dt>usage</dt>
					<dd className="truncate">
						{usageLine(task)} · {elapsed(task, now) || "not started"}
						{task.runs > 1 ? ` · ${task.runs} runs` : ""}
					</dd>
					{task.worktree && (
						<>
							<dt>branch</dt>
							<dd className="flex items-center gap-1 truncate font-mono">
								<GitBranchIcon className="size-3" aria-hidden /> {task.worktree.branch}
								{task.worktree.commits ? ` (${task.worktree.commits} commits)` : ""}
							</dd>
						</>
					)}
				</dl>
				{task.error && <p className="text-destructive mt-2 ps-9 text-xs">{task.error}</p>}
			</div>

			<Transcript
				entries={transcript}
				running={task.status === "running"}
				activity={task.activity}
				waiting={task.waiting}
			/>

			<SteerForm task={task} active={active} />
		</div>
	);
}

function Transcript({
	entries,
	running,
	activity,
	waiting,
}: {
	entries: TranscriptEntry[] | undefined;
	running: boolean;
	activity?: string;
	waiting?: string;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const stick = useRef(true);
	// biome-ignore lint/correctness/useExhaustiveDependencies: scroll when entries change
	useEffect(() => {
		const el = ref.current;
		if (el && stick.current) el.scrollTop = el.scrollHeight;
	}, [entries?.length, activity, waiting]);

	return (
		<div
			ref={ref}
			onScroll={(e) => {
				const el = e.currentTarget;
				stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
			}}
			className="min-h-0 flex-1 overflow-y-auto px-3 py-3"
		>
			{!entries ? (
				<p className="text-muted-foreground flex items-center gap-2 text-xs">
					<Loader2Icon className="size-3.5 animate-spin" /> Loading transcript…
				</p>
			) : (
				<ol className="flex flex-col gap-2">
					{entries.map((e, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: entries are append-only
						<TranscriptItem key={i} entry={e} />
					))}
					{running && waiting ? (
						<WaitingLine target={waiting} />
					) : (
						running && (
							<li className="text-muted-foreground flex items-center gap-2 text-xs">
								<Loader2Icon className="size-3.5 animate-spin" aria-hidden /> {activity || "working…"}
							</li>
						)
					)}
				</ol>
			)}
		</div>
	);
}

/** A task waiting in `watch`: its model is not called until the wait ends. */
function WaitingLine({ target }: { target: string }) {
	return (
		<li className="rounded-lg border border-sky-500/30 bg-sky-500/[0.06] px-2.5 py-2 text-xs">
			<div className="flex items-center gap-2 font-medium text-sky-700 dark:text-sky-300">
				<span className="relative flex size-2" aria-hidden>
					<span className="absolute inline-flex size-full animate-ping rounded-full bg-sky-500 opacity-60" />
					<span className="relative inline-flex size-2 rounded-full bg-sky-500" />
				</span>
				Waiting for{" "}
				{target === "a message" ? (
					<span className="font-normal">a message (the answer to its question)</span>
				) : (
					<span className="truncate font-mono font-normal">{target}</span>
				)}
			</div>
			<div className="text-muted-foreground mt-1 ps-4">
				{target === "a message"
					? "No model calls while it waits. Your answer, a steer or a note addressed to it ends the wait."
					: "No model calls while it waits. A match, a steer or a note addressed to it ends the wait."}
			</div>
		</li>
	);
}

function TranscriptItem({ entry }: { entry: TranscriptEntry }) {
	switch (entry.kind) {
		case "prompt":
		case "steer":
		case "continue":
			return (
				<li className="bg-background rounded-lg border px-2.5 py-2 text-xs">
					<div className="text-muted-foreground mb-1 font-medium uppercase tracking-wide">{entry.kind}</div>
					<div className="whitespace-pre-wrap">{entry.text}</div>
				</li>
			);
		case "assistant":
			return <li className="text-sm leading-relaxed whitespace-pre-wrap">{entry.text}</li>;
		case "tool":
			return (
				<li className="text-muted-foreground flex items-center gap-1.5 font-mono text-xs">
					{entry.name === "watch" ? (
						<EyeIcon className="size-3 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden />
					) : (
						<WrenchIcon className="size-3 shrink-0" aria-hidden />
					)}
					<span className="text-foreground">{entry.name}</span>
					<span className="truncate">{entry.summary}</span>
				</li>
			);
		case "tool_result":
			return (
				<li className="ps-4.5">
					<details>
						<summary
							className={cn(
								"cursor-pointer truncate font-mono text-xs select-none",
								entry.isError ? "text-destructive" : "text-muted-foreground",
							)}
						>
							{entry.isError ? "error: " : "↳ "}
							{entry.text.split("\n")[0]}
						</summary>
						<pre className="bg-muted/60 mt-1 max-h-60 overflow-auto rounded-md p-2 text-[11px] whitespace-pre-wrap">
							{entry.text}
						</pre>
					</details>
				</li>
			);
		case "note": {
			// A scratchpad entry from another task, the main agent or the user: "#3 t1 "store" [api]: text".
			const [, head = "", body = entry.text] = /^(#\d+ [^:]*?):\s?([\s\S]*)$/.exec(entry.text) ?? [];
			return (
				<li className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-2.5 py-2 text-xs">
					<div className="text-muted-foreground mb-1 flex items-center gap-1.5 font-medium">
						<StickyNoteIcon className="size-3 shrink-0" aria-hidden />
						<span>scratchpad{head && ` ${head}`}</span>
					</div>
					<div className="whitespace-pre-wrap">{body}</div>
				</li>
			);
		}
		case "error":
			return <li className="text-destructive text-xs">{entry.text}</li>;
		default:
			return <li className="text-muted-foreground text-xs italic">{entry.text}</li>;
	}
}

function SteerForm({ task, active }: { task: TaskView; active: boolean }) {
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const canSend = active || task.canContinue;

	const submit = async (e?: FormEvent) => {
		e?.preventDefault();
		if (!text.trim() || busy) return;
		setBusy(true);
		try {
			await api.steer(task.id, text.trim());
			setText("");
		} catch (err) {
			showError(err);
		} finally {
			setBusy(false);
		}
	};
	const cancel = async () => {
		setBusy(true);
		try {
			await api.cancel(task.id);
		} catch (err) {
			showError(err);
		} finally {
			setBusy(false);
		}
	};

	return (
		<form onSubmit={submit} className="border-t p-3">
			<Textarea
				value={text}
				onChange={(e) => setText(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
						e.preventDefault();
						void submit();
					}
				}}
				disabled={!canSend}
				placeholder={
					active
						? "Steer this task: it reads your message before its next step"
						: task.canContinue
							? "Continue this task with its full context"
							: "This task can't be continued"
				}
				className="bg-background max-h-40 min-h-16 resize-none text-sm"
				aria-label={active ? "Steer message" : "Continue message"}
			/>
			<div className="mt-2 flex items-center justify-between gap-2">
				<span className="text-muted-foreground text-xs">Goes straight to the subagent, not via the main agent.</span>
				<div className="flex gap-2">
					{active && (
						<Button type="button" variant="outline" size="sm" onClick={cancel} disabled={busy}>
							<SquareIcon className="size-3 fill-current" /> Cancel
						</Button>
					)}
					<Button type="submit" size="sm" disabled={!canSend || busy || !text.trim()}>
						{active ? "Steer" : "Continue"}
					</Button>
				</div>
			</div>
		</form>
	);
}
