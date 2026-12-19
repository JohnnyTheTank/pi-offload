import { AuiIf } from "@assistant-ui/react";
import { CircleAlertIcon, XIcon } from "lucide-react";
import { Thread } from "@/components/assistant-ui/elements/thread.aui";
import { TaskPanel } from "@/components/offload/task-panel";
import { cn } from "@/lib/utils";
import { OffloadRuntimeProvider } from "@/runtime";
import { clearError, useStore } from "@/store";

export function App() {
	return (
		<OffloadRuntimeProvider>
			<div className="flex h-dvh flex-col">
				<Header />
				<ErrorBanner />
				<main className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[minmax(0,1fr)_400px]">
					<div className="min-h-0">
						<Thread components={{ Welcome, ComposerExtra: PendingSteers }} />
					</div>
					<div className="hidden min-h-0 md:block">
						<TaskPanel />
					</div>
				</main>
			</div>
		</OffloadRuntimeProvider>
	);
}

function Header() {
	const info = useStore((s) => s.info);
	const connected = useStore((s) => s.connected);
	return (
		<header className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b px-4 py-2.5">
			<h1 className="text-sm font-semibold">
				pi-offload <span className="text-muted-foreground font-normal">web demo</span>
			</h1>
			{info?.mock && (
				<span className="rounded-full bg-violet-500/15 px-2 py-0.5 text-[11px] font-medium text-violet-700 dark:text-violet-300">
					mock models
				</span>
			)}
			{info && (
				<span className="text-muted-foreground min-w-0 truncate text-xs">
					main <span className="text-foreground">{info.model}</span> · subagents{" "}
					<span className="text-foreground">{info.subagentModel}</span> · cwd{" "}
					<span className="font-mono">{info.cwd}</span>
				</span>
			)}
			<span className="text-muted-foreground ms-auto flex items-center gap-1.5 text-xs">
				<span className={cn("size-2 rounded-full", connected ? "bg-emerald-500" : "bg-amber-500 animate-pulse")} />
				{connected ? "connected" : "connecting…"}
			</span>
		</header>
	);
}

function ErrorBanner() {
	const error = useStore((s) => s.error);
	if (!error) return null;
	return (
		<div
			role="alert"
			className="border-destructive/30 bg-destructive/10 text-destructive flex items-center gap-2 border-b px-4 py-2 text-sm"
		>
			<CircleAlertIcon className="size-4 shrink-0" />
			<span className="min-w-0 flex-1">{error}</span>
			<button type="button" onClick={clearError} className="rounded p-0.5 hover:bg-black/5" aria-label="Dismiss">
				<XIcon className="size-4" />
			</button>
		</div>
	);
}

function Welcome() {
	return (
		<div className="mb-6 flex flex-col gap-2 px-2">
			<p className="text-2xl font-medium tracking-tight">Hand work to background subagents.</p>
			<p className="text-muted-foreground text-sm leading-relaxed">
				The main agent delegates multi-step work with <code className="text-xs">delegate</code> and stays free to talk.
				Tasks run in parallel on the right, where you can watch, steer, continue or cancel them. Their results come back
				here by themselves.
			</p>
		</div>
	);
}

/** Messages sent while the main agent works wait for its next step; pi takes them then. */
function PendingSteers() {
	const pending = useStore((s) => s.pendingSteers.length);
	return (
		<AuiIf condition={(s) => s.thread.isRunning || pending > 0}>
			<span className="text-muted-foreground text-xs">
				{pending > 0
					? `${pending} message${pending > 1 ? "s" : ""} waiting for the agent's next step`
					: "Working. A message now steers this turn."}
			</span>
		</AuiIf>
	);
}
