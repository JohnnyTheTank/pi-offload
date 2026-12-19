/**
 * Access to pi internals that have no public API yet. Kept in one place so a pi update that
 * changes them breaks one function, with a test that says so.
 */
import path from "node:path";
import type { ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";

/**
 * The main session's ModelRuntime. `ExtensionContext` exposes only the ModelRegistry, which wraps
 * the runtime in a TS-private `runtime` field. Sharing it gives subagents the same credentials,
 * OAuth refresh and providers registered by other extensions. Returns undefined if the field is
 * gone; callers then fall back to a runtime created from the agent directory.
 */
export function runtimeOf(ctx: Pick<ExtensionContext, "modelRegistry">): ModelRuntime | undefined {
	const runtime = (ctx.modelRegistry as unknown as { runtime?: ModelRuntime } | undefined)?.runtime;
	return runtime && typeof (runtime as { getModel?: unknown }).getModel === "function" ? runtime : undefined;
}

/** Paths of extensions the main session loaded only for this run (`pi -e <path>`). */
export function temporaryExtensionPaths(
	tools: readonly { sourceInfo?: { path?: string; scope?: string; source?: string } }[],
	commands: readonly { sourceInfo?: { path?: string; scope?: string; source?: string } }[] = [],
	argv: readonly string[] = process.argv,
	cwd = process.cwd(),
): string[] {
	const paths = new Set<string>();
	for (const item of [...tools, ...commands]) {
		const info = item.sourceInfo;
		// `-e` extensions are { source: "cli", scope: "temporary" }. Built-in tools are temporary too,
		// but have synthetic paths such as `builtin:read` or `<inline:name>`.
		if (info?.scope !== "temporary" || !info.path || (info.source && info.source !== "cli")) continue;
		if (info.path.startsWith("<") || info.path.startsWith("builtin:")) continue;
		paths.add(path.resolve(info.path));
	}
	// Extensions that register no tools or commands only show up on the command line. Package
	// sources (npm:, git:, URLs) are skipped: their tools above already carry the resolved path.
	for (let i = 0; i < argv.length - 1; i++) {
		if (argv[i] === "-e" || argv[i] === "--extension") {
			const value = argv[i + 1]!;
			if (!/^(npm:|git:|https?:|ssh:)/.test(value)) paths.add(path.resolve(cwd, value));
		}
	}
	return [...paths];
}

export interface CliCapabilityFlags {
	noExtensions: boolean;
	noMcp: boolean;
	noSkills: boolean;
	noContextFiles: boolean;
}

/** pi CLI flags that turn capabilities off for the main agent; subagents follow them. */
export function cliCapabilityFlags(argv: readonly string[] = process.argv): CliCapabilityFlags {
	const has = (...names: string[]) => names.some((n) => argv.includes(n));
	return {
		noExtensions: has("--no-extensions", "-ne"),
		noMcp: has("--no-mcp"),
		noSkills: has("--no-skills", "-ns"),
		noContextFiles: has("--no-context-files", "-nc"),
	};
}

/** Whether pi runs in print or json mode (`pi -p`, `--mode json`): the process exits when the run ends. */
export function cliPrintMode(argv: readonly string[] = process.argv): boolean {
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "-p" || argv[i] === "--print") return true;
		if (argv[i] === "--mode" && (argv[i + 1] === "json" || argv[i + 1] === "text")) return true;
	}
	return false;
}
