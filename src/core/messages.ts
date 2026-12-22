/** Reading messages and tool calls, whatever engine they come from. */
import { createHash } from "node:crypto";

/** Identifies a tool call by tool and arguments: equal keys are repeats of the same call. */
export function callKey(tool: string, args: unknown): string {
	let json: string;
	try {
		json = JSON.stringify(args) ?? "";
	} catch {
		json = String(args);
	}
	return createHash("sha1").update(tool).update("\0").update(json).digest("hex").slice(0, 16);
}

/** Text of a message content (string or content blocks). */
export function textOf(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.filter((c): c is { type: "text"; text: string } => c?.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join("\n")
		.trim();
}

/** Short human summary of tool arguments, e.g. a path or command. */
export function summarizeArgs(args: unknown, tool?: string): string {
	if (!args || typeof args !== "object") return "";
	const a = args as Record<string, unknown>;
	if (tool === "watch") {
		// What it waits for: "logs/server.log /ERROR/" or "$ curl -sf …/health".
		const target = typeof a.file === "string" ? a.file : typeof a.command === "string" ? `$ ${a.command}` : "a message";
		const pattern = typeof a.pattern === "string" && a.pattern ? ` /${a.pattern}/` : "";
		const line = `${target}${pattern}`.replace(/\s+/g, " ").trim();
		return line.length > 80 ? `${line.slice(0, 79)}…` : line;
	}
	for (const key of ["command", "path", "file_path", "file", "pattern", "query", "url", "code"]) {
		const value = a[key];
		if (typeof value === "string") {
			const line = value.replace(/\s+/g, " ").trim();
			return line.length > 60 ? `${line.slice(0, 59)}…` : line;
		}
	}
	return "";
}
