import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createDispatch } from "./dispatch.ts";

export { createDispatch, type Dispatch, type DispatchOptions } from "./dispatch.ts";
export { DELEGATION_PROMPT, SUBAGENT_PROMPT, formatTaskList, taskDetail, taskLine } from "./prompt.ts";
export { parseModelSpec, resolveModelSpec, THINKING_LEVELS } from "./model-spec.ts";
export { createSdkSessionFactory, type SubagentOptions } from "./subagent-session.ts";
export {
	type SessionFactory,
	type SubagentEvent,
	type SubagentHandle,
	type Task,
	TaskManager,
	type TaskManagerOptions,
	type TaskSpec,
	type TaskStatus,
} from "./task-manager.ts";

/** Default export for `pi -e`, pi packages and ~/.pi/agent/extensions: one dispatcher per session. */
export default function piDispatch(pi: ExtensionAPI): void {
	createDispatch().extension(pi);
}
