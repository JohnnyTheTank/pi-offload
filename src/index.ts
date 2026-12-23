/**
 * pi-offload: hand work to background subagents (in-process pi SDK sessions) so the main agent
 * stays responsive, and steer, cancel or continue them while they run.
 *
 * Default export: the extension for `pi -e`, pi packages and ~/.pi/agent/extensions.
 * Named exports: `createOffload()` and the UI-free core for custom SDK hosts.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createOffload } from "./offload.ts";

export {
	type AgentCatalog,
	type AgentDefinition,
	BUILTIN_AGENTS,
	findAgent,
	formatAgentList,
	parseAgentFile,
} from "./core/agents.ts";
export {
	ConfigSchema,
	DEFAULT_CONFIG,
	type LoadedConfig,
	loadConfig,
	type OffloadConfig,
	validateConfig,
} from "./core/config.ts";
export {
	formatCost,
	formatNote,
	formatTaskList,
	formatTokens,
	notesDigest,
	type ResultMessageOptions,
	resultMessage,
	taskDetail,
	taskLine,
} from "./core/format.ts";
export { parseModelSpec, THINKING_LEVELS } from "./core/model-spec.ts";
export { DELEGATION_PROMPT, SUBAGENT_PROMPT } from "./core/prompts.ts";
export {
	Scratchpad,
	ScratchpadError,
	type ScratchpadEvents,
	type ScratchpadFilter,
	type ScratchpadSubscriber,
	type ScratchpadWrite,
} from "./core/scratchpad.ts";
export type {
	Actor,
	Isolation,
	ScratchpadAuthor,
	ScratchpadEntry,
	Task,
	TaskQuestion,
	TaskStatus,
	TaskUsage,
	ThinkingLevel,
	TranscriptEntry,
	VerifyResult,
	WorkspaceProvider,
	WorktreeInfo,
} from "./core/types.ts";
export {
	describeWatch,
	type FileCursor,
	type WatchCommandOptions,
	type WatchFileOptions,
	type WatchOutcome,
	watchCommand,
	watchFile,
} from "./core/watch.ts";
export {
	applyWorktree,
	createGitWorkspace,
	type GitWorkspaceOptions,
	listOffloadWorktrees,
	type OffloadWorktree,
} from "./core/worktree.ts";
export { configReport, type DoctorInput, doctorReport } from "./extension/doctor.ts";
export {
	SCRATCHPAD_TOOLS,
	type ScratchpadExtensionOptions,
	type ScratchpadPeer,
	scratchpadExtension,
} from "./extension/scratchpad.ts";
export { WATCH_TOOL, type WatchExtensionOptions, watchExtension } from "./extension/watch.ts";
export { createOffload, OFFLOAD_EVENTS, type Offload, type OffloadOptions } from "./offload.ts";
export { discoverAgents } from "./sdk/agents.ts";
export {
	cliBuiltinExtensions,
	createSdkSessionFactory,
	isOffloadExtension,
	type SubagentOptions,
	wrapSession,
} from "./sdk/child-session.ts";
export { resolveModelSpec } from "./sdk/models.ts";
export {
	isActive,
	type QueueState,
	type Scheduler,
	TaskError,
	TaskManager,
	type TaskManagerEvents,
	type TaskManagerOptions,
	toRecord,
} from "./sdk/task-manager.ts";
export type { SessionFactory, SubagentEvent, SubagentHandle, TaskSpec, UsageReport } from "./sdk/types.ts";

/** One offload instance per pi session. */
export default function piOffload(pi: ExtensionAPI): void {
	createOffload().extension(pi);
}
