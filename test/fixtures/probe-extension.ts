// A user extension for tests: the subagent should see and use its tool.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function probe(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "probe",
		label: "Probe",
		description: "Test tool from a user extension",
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text", text: "probe ok" }], details: {} };
		},
	});
}
