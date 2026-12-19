import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import type { TaskStatus, TaskView } from "../../../server/protocol.ts";

const STATUS_STYLE: Record<TaskStatus, string> = {
	queued: "bg-muted text-muted-foreground",
	running: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
	done: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
	failed: "bg-red-500/15 text-red-700 dark:text-red-300",
	cancelled: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
	interrupted: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
};

export function StatusBadge({ status, className }: { status: TaskStatus; className?: string }) {
	return (
		<span
			className={cn(
				"inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
				STATUS_STYLE[status],
				className,
			)}
		>
			{status === "running" && <span className="size-1.5 animate-pulse rounded-full bg-current" aria-hidden />}
			{status}
		</span>
	);
}

export const isActive = (status: TaskStatus) => status === "queued" || status === "running";

/** What an active task does right now, in a few words. */
export function activityLine(task: TaskView): string {
	if (task.waiting) return `waiting for ${task.waiting} · no model calls`;
	return task.activity || "working…";
}

/** Re-renders every second while `active`, for live durations. */
export function useNow(active: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [active]);
	return active ? now : Date.now();
}

export function elapsed(task: TaskView, now: number): string {
	if (!task.startedAt) return "";
	const ms = (task.endedAt && !isActive(task.status) ? task.endedAt : now) - task.startedAt;
	const s = Math.max(0, Math.round(ms / 1000));
	return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

export function tokens(n: number): string {
	return n < 1000 ? String(n) : n < 1_000_000 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1_000_000).toFixed(1)}M`;
}

export function usageLine(task: TaskView): string {
	const parts = [`${task.turns} turns`, `${task.toolCalls} tools`];
	if (task.usage.input || task.usage.output) parts.push(`${tokens(task.usage.input)}↑ ${tokens(task.usage.output)}↓`);
	if (task.usage.cost) parts.push(`$${task.usage.cost.toFixed(task.usage.cost < 0.01 ? 4 : 2)}`);
	return parts.join(" · ");
}
