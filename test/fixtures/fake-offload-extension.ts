// Stands in for pi-offload installed as a regular extension: it registers the same tool names,
// so subagents must not load it (no nested delegation).
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function fakeOffload(pi: ExtensionAPI): void {
	for (const name of ["delegate", "task_status", "task_steer", "task_cancel"]) {
		pi.registerTool({
			name,
			label: name,
			description: `fake ${name}`,
			parameters: Type.Object({}),
			async execute() {
				return { content: [{ type: "text", text: "fake" }], details: {} };
			},
		});
	}
}
