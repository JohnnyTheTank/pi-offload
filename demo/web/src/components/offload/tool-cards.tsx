/**
 * Chat cards for pi-offload: the main agent's `delegate` calls, the results that arrive on
 * their own, and pi-offload's notices. Other tools use the registry's ToolFallback.
 */
import { defineToolkit, type ToolCallMessagePartComponent } from "@assistant-ui/react";
import { ArrowUpRightIcon, InboxIcon, InfoIcon, SendIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { selectTask, useStore } from "@/store";
import { NOTICE_TOOL, RESULT_TOOL, type ResultArgs } from "../../../server/protocol.ts";
import { elapsed, isActive, StatusBadge, usageLine, useNow } from "./status.tsx";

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
						{isActive(task.status) ? task.activity || "working…" : usageLine(task)}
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

const NoticeLine: ToolCallMessagePartComponent<Record<string, unknown>, string> = ({ result }) => (
	<div className="text-muted-foreground my-2 flex items-start gap-2 text-xs">
		<InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
		<span>{typeof result === "string" ? result.replace(/^\[offload\]\s*/, "") : ""}</span>
	</div>
);

export const toolkit = defineToolkit({
	delegate: { type: "backend", display: "standalone", render: DelegateCard },
	[RESULT_TOOL]: { type: "backend", display: "standalone", render: ResultCard },
	[NOTICE_TOOL]: { type: "backend", display: "standalone", render: NoticeLine },
});
