/**
 * Chat cards for pi-offload: the main agent's `delegate` calls, the results that arrive on
 * their own, the reports of running tasks, and pi-offload's notices. Other tools use the
 * registry's ToolFallback.
 */
import { defineToolkit, type ToolCallMessagePartComponent } from "@assistant-ui/react";
import { ArrowUpRightIcon, InboxIcon, InfoIcon, MessageCircleQuestionIcon, RadioIcon, SendIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { selectTask, useStore } from "@/store";
import {
	NOTICE_TOOL,
	REPORT_TOOL,
	RESULT_TOOL,
	type ReportArgs,
	type ResultArgs,
	type ScratchpadEntry,
} from "../../../server/protocol.ts";
import { activityLine, elapsed, isActive, StatusBadge, usageLine, useNow } from "./status.tsx";

type DelegateArgs = { title?: string; task?: string; agent?: string; isolation?: string };

const cardClass = "my-2 w-full rounded-xl border bg-card text-card-foreground text-sm shadow-xs";

const DelegateCard: ToolCallMessagePartComponent<DelegateArgs, string> = ({ args, result, isError }) => {
	const id = typeof result === "string" ? /\bTask (t\d+)\b/.exec(result)?.[1] : undefined;
	const task = useStore((s) => (id ? s.tasks[id] : undefined));
	const selected = useStore((s) => s.selected === id && id !== undefined);
	const now = useNow(!!task && isActive(task.status));

	return (
		<div className={cn(cardClass, selected && "ring-ring/40 ring-2")}>
			<div className="flex items-center gap-2 px-3 pt-2.5">
				<SendIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
				<span className="text-muted-foreground text-xs">
					Delegated{id ? <span className="text-foreground font-mono"> {id}</span> : null}
					{args.agent ? ` · ${args.agent}` : ""}
					{args.isolation === "worktree" ? " · worktree" : ""}
				</span>
				<span className="ms-auto">
					{task ? (
						<StatusBadge status={task.status} />
					) : isError ? (
						<span className="text-destructive text-xs">failed</span>
					) : (
						<span className="text-muted-foreground text-xs">starting…</span>
					)}
				</span>
			</div>
			<div className="px-3 pt-1 font-medium">{args.title ?? "Background task"}</div>
			{isError && typeof result === "string" && <div className="text-destructive px-3 pt-1 text-xs">{result}</div>}
			{task && (
				<div className="flex items-center gap-2 px-3 pt-1 pb-2.5">
					<span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
						{isActive(task.status) ? activityLine(task) : usageLine(task)}
					</span>
					<span className="text-muted-foreground font-mono text-xs tabular-nums">{elapsed(task, now)}</span>
					<button
						type="button"
						onClick={() => selectTask(task.id)}
						className="hover:bg-accent inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium"
					>
						Open <ArrowUpRightIcon className="size-3" aria-hidden />
					</button>
				</div>
			)}
			{!task && <div className="pb-2.5" />}
		</div>
	);
};

const ResultCard: ToolCallMessagePartComponent<ResultArgs, string> = ({ args, result }) => {
	// pi-offload joins the results of tasks that finish together with "---".
	const sections = (typeof result === "string" ? result : "").split("\n\n---\n\n").map((section) => {
		const [head = "", ...rest] = section.split("\n");
		return { head: head.replace(/^\[offload\]\s*/, ""), body: rest.join("\n").trim() };
	});
	return (
		<div className={cn(cardClass, "border-emerald-500/30 bg-emerald-500/[0.04]")}>
			<div className="flex flex-wrap items-center gap-2 px-3 pt-2.5">
				<InboxIcon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
				<span className="text-muted-foreground text-xs">Result arrived</span>
				{args.tasks?.map((t) => (
					<button
						key={t.id}
						type="button"
						onClick={() => selectTask(t.id)}
						className="hover:bg-accent inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs"
					>
						<span className="font-mono">{t.id}</span>
						<span className="max-w-48 truncate">{t.title}</span>
						<StatusBadge status={t.status} />
					</button>
				))}
			</div>
			<div className="px-3 pt-1 pb-2.5">
				{sections.map(({ head, body }) => (
					<div key={head} className="pt-1">
						<div className="text-muted-foreground text-xs">{head}</div>
						{body && (
							<details>
								<summary className="text-muted-foreground hover:text-foreground cursor-pointer text-xs select-none">
									What the subagent reported
								</summary>
								<pre className="bg-muted/50 mt-2 max-h-72 overflow-auto rounded-md p-2.5 font-sans text-xs whitespace-pre-wrap">
									{body}
								</pre>
							</details>
						)}
					</div>
				))}
			</div>
		</div>
	);
};

/**
 * What running tasks reported to the main agent (scratchpad entries with `to: ["main"]`), shown
 * from the scratchpad the browser already has. The main agent's reaction follows below the card.
 */
const ReportCard: ToolCallMessagePartComponent<ReportArgs, string> = ({ args, result }) => {
	const seqs = args.seqs ?? [];
	const notes = useStore((s) => s.notes);
	const entries = seqs.map((seq) => notes.find((n) => n.seq === seq)).filter((n): n is ScratchpadEntry => !!n);
	const question = entries.some((e) => e.question);
	const tasks = [
		...new Map(entries.flatMap((e) => (e.author.kind === "task" ? [[e.author.id, e.author]] : []))).values(),
	];
	const Icon = question ? MessageCircleQuestionIcon : RadioIcon;

	return (
		<div
			className={cn(
				cardClass,
				question ? "border-violet-500/30 bg-violet-500/[0.04]" : "border-amber-500/30 bg-amber-500/[0.04]",
			)}
		>
			<div className="flex flex-wrap items-center gap-2 px-3 pt-2.5">
				<Icon
					className={cn(
						"size-3.5 shrink-0",
						question ? "text-violet-600 dark:text-violet-400" : "text-amber-600 dark:text-amber-400",
					)}
					aria-hidden
				/>
				<span className="text-muted-foreground text-xs">
					{question ? "Question" : entries.length > 1 ? "Reports" : "Report"} while the task runs
				</span>
				{tasks.map((t) => (
					<button
						key={t.id}
						type="button"
						onClick={() => selectTask(t.id)}
						className="hover:bg-accent inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs"
					>
						<span className="font-mono">{t.id}</span>
						<span className="max-w-48 truncate">{t.title}</span>
						<ArrowUpRightIcon className="size-3" aria-hidden />
					</button>
				))}
			</div>
			{entries.length ? (
				<ul className="flex flex-col gap-1.5 px-3 pt-1.5 pb-2.5">
					{entries.map((e) => (
						<li key={e.seq} className="text-sm">
							{(e.topic || entries.length > 1) && (
								<div className="text-muted-foreground text-xs">
									#{e.seq}
									{e.author.kind === "task" && entries.length > 1 ? ` ${e.author.id}` : ""}
									{e.topic ? ` · ${e.topic}` : ""}
								</div>
							)}
							<div className="break-words whitespace-pre-wrap">{e.text}</div>
						</li>
					))}
				</ul>
			) : (
				// The entries are not in this browser yet (or the server restarted): show the message itself.
				<pre className="text-muted-foreground px-3 pt-1 pb-2.5 font-sans text-xs whitespace-pre-wrap">
					{typeof result === "string" ? result.replace(/^\[scratchpad\][^\n]*\n/, "") : ""}
				</pre>
			)}
		</div>
	);
};

const NoticeLine: ToolCallMessagePartComponent<Record<string, unknown>, string> = ({ result }) => (
	<div className="text-muted-foreground my-2 flex items-start gap-2 text-xs">
		<InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
		<span>{typeof result === "string" ? result.replace(/^\[offload\]\s*/, "") : ""}</span>
	</div>
);

export const toolkit = defineToolkit({
	delegate: { type: "backend", display: "standalone", render: DelegateCard },
	[RESULT_TOOL]: { type: "backend", display: "standalone", render: ResultCard },
	[REPORT_TOOL]: { type: "backend", display: "standalone", render: ReportCard },
	[NOTICE_TOOL]: { type: "backend", display: "standalone", render: NoticeLine },
});
