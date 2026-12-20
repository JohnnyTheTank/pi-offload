/**
 * Layered configuration: defaults < ~/.pi/agent/offload.json < <project>/.pi/offload.json.
 * The project file is read only when the project is trusted. Invalid keys are dropped and reported.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";

export const CONFIG_FILE = "offload.json";

export const ConfigSchema = Type.Object({
	$schema: Type.Optional(Type.String()),
	subagentModel: Type.Optional(
		Type.String({ description: 'Default subagent model, "provider/id[:thinking]". Default: the main model.' }),
	),
	models: Type.Optional(
		Type.Object(
			{
				fast: Type.Optional(Type.String({ description: "Watching, simple lookups, mechanical edits." })),
				standard: Type.Optional(Type.String({ description: "Normal work. Default: subagentModel." })),
				strong: Type.Optional(Type.String({ description: "Hard debugging, design, reviews of risky changes." })),
			},
			{
				additionalProperties: false,
				description:
					'Model per tier, "provider/id[:thinking]". The main agent picks a tier for each task. A tier without a model uses the default model with less (fast) or more (strong) thinking.',
			},
		),
	),
	defaultAgent: Type.Optional(Type.String({ description: 'Agent used when delegate names none. Default "general".' })),
	maxConcurrent: Type.Optional(Type.Integer({ minimum: 1, maximum: 64, description: "Subagents running at once." })),
	maxRetained: Type.Optional(Type.Integer({ minimum: 0, description: "Finished sessions kept loaded." })),
	maxTurns: Type.Optional(Type.Integer({ minimum: 0, description: "Turns per run before wrap-up; 0 = unlimited." })),
	graceTurns: Type.Optional(Type.Integer({ minimum: 0, description: "Turns after the wrap-up request before abort." })),
	timeoutMinutes: Type.Optional(
		Type.Number({
			minimum: 0,
			description:
				"Working time per run before the subagent is asked to wrap up; time in watch does not count; 0 = none.",
		}),
	),
	verifyRetries: Type.Optional(
		Type.Integer({
			minimum: 0,
			description:
				"When a task's verify command fails, continue the task this many times to fix it before reporting; 0 = report at once.",
		}),
	),
	stallToolMinutes: Type.Optional(
		Type.Number({
			minimum: 0,
			description: "Tell the main agent when a subagent's tool call (other than watch) runs this long; 0 = off.",
		}),
	),
	stallIdleMinutes: Type.Optional(
		Type.Number({
			minimum: 0,
			description:
				"Tell the main agent when a subagent makes no progress (no new successful tool call) for this long; time in watch does not count; 0 = off.",
		}),
	),
	headlessWaitMinutes: Type.Optional(
		Type.Number({
			minimum: 0,
			description:
				"In print and json mode (pi -p): how long the end of the main run waits for background tasks before it cancels them; 0 = no limit.",
		}),
	),
	resultMaxChars: Type.Optional(Type.Integer({ minimum: 500, description: "Result characters put into context." })),
	reportUsage: Type.Optional(Type.Boolean({ description: "Count subagent usage in the session totals." })),
	persistSessions: Type.Optional(Type.Boolean({ description: "Save subagent sessions so tasks survive restarts." })),
	sessionRetentionDays: Type.Optional(Type.Number({ minimum: 0, description: "Delete saved sessions after N days." })),
	extensions: Type.Optional(
		Type.Union([Type.Literal("inherit"), Type.Literal("none")], {
			description: '"inherit": subagents load the same extensions as the main agent. "none": only built-in tools.',
		}),
	),
	mcp: Type.Optional(Type.Boolean({ description: "Connect MCP servers in subagents." })),
	scratchpad: Type.Optional(
		Type.Union([Type.Literal("push"), Type.Literal("pull"), Type.Literal("off")], {
			description:
				'Shared scratchpad for subagents, main agent and user. "push": running subagents get new entries before their next step. "pull": only at the start of a run and on request. "off": no scratchpad tools.',
		}),
	),
	delegationPrompt: Type.Optional(Type.Boolean({ description: "Add the delegation rules to the main prompt." })),
	widget: Type.Optional(Type.Boolean({ description: "Show running tasks above the editor." })),
	shortcut: Type.Optional(Type.String({ description: 'Key that opens the task browser; "" disables it.' })),
});

export type OffloadConfigFile = Static<typeof ConfigSchema>;
export type OffloadConfig = Required<Omit<OffloadConfigFile, "$schema" | "subagentModel">> & {
	subagentModel?: string;
};

export const DEFAULT_CONFIG: OffloadConfig = {
	models: {},
	defaultAgent: "general",
	maxConcurrent: 4,
	maxRetained: 8,
	maxTurns: 200,
	graceTurns: 3,
	timeoutMinutes: 0,
	verifyRetries: 1,
	stallToolMinutes: 5,
	stallIdleMinutes: 10,
	headlessWaitMinutes: 30,
	resultMaxChars: 8000,
	reportUsage: true,
	persistSessions: true,
	sessionRetentionDays: 30,
	extensions: "inherit",
	mcp: true,
	scratchpad: "push",
	delegationPrompt: true,
	widget: true,
	shortcut: "alt+o",
};

/** `options`: set by the host in `createOffload({ config })`. */
export type ConfigSource = "default" | "global" | "project" | "options";

export interface ConfigDiagnostic {
	file: string;
	level: "error" | "warning";
	message: string;
}

export interface LoadedConfig {
	config: OffloadConfig;
	/** Where each key's value came from. */
	sources: Record<keyof OffloadConfig, ConfigSource>;
	files: { global: string; project?: string };
	diagnostics: ConfigDiagnostic[];
}

const validate = Compile(ConfigSchema);
const KNOWN_KEYS = new Set(Object.keys(ConfigSchema.properties));

/** Validates one parsed config object. Invalid and unknown keys are removed and reported. */
export function validateConfig(
	value: unknown,
	file: string,
): { config: OffloadConfigFile; diagnostics: ConfigDiagnostic[] } {
	const diagnostics: ConfigDiagnostic[] = [];
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return { config: {}, diagnostics: [{ file, level: "error", message: "must be a JSON object" }] };
	}
	const input: Record<string, unknown> = { ...(value as Record<string, unknown>) };
	for (const key of Object.keys(input)) {
		if (!KNOWN_KEYS.has(key)) {
			diagnostics.push({ file, level: "warning", message: `unknown key "${key}" (ignored)` });
			delete input[key];
		}
	}
	if (!validate.Check(input)) {
		for (const error of validate.Errors(input)) {
			const key = error.instancePath.replace(/^\//, "").split("/")[0];
			if (!key) continue;
			diagnostics.push({ file, level: "error", message: `"${key}": ${error.message} (ignored)` });
			delete input[key];
		}
	}
	return { config: input as OffloadConfigFile, diagnostics };
}

function readConfigFile(file: string, diagnostics: ConfigDiagnostic[]): OffloadConfigFile {
	if (!existsSync(file)) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
	} catch (err) {
		diagnostics.push({ file, level: "error", message: `invalid JSON: ${(err as Error).message}` });
		return {};
	}
	const result = validateConfig(parsed, file);
	diagnostics.push(...result.diagnostics);
	return result.config;
}

/** Loads and merges the global and (if trusted) project config files. */
export function loadConfig(options: { agentDir: string; cwd: string; projectTrusted: boolean }): LoadedConfig {
	const diagnostics: ConfigDiagnostic[] = [];
	const globalFile = path.join(options.agentDir, CONFIG_FILE);
	const projectFile = options.projectTrusted ? findProjectConfig(options.cwd) : undefined;
	const global = readConfigFile(globalFile, diagnostics);
	const project = projectFile ? readConfigFile(projectFile, diagnostics) : {};

	const config: OffloadConfig = { ...DEFAULT_CONFIG };
	const sources = Object.fromEntries(Object.keys(DEFAULT_CONFIG).map((k) => [k, "default"])) as LoadedConfig["sources"];
	const apply = (layer: OffloadConfigFile, source: ConfigSource) => {
		for (const [key, value] of Object.entries(layer)) {
			if (key === "$schema" || value === undefined) continue;
			(config as Record<string, unknown>)[key] = value;
			sources[key as keyof OffloadConfig] = source;
		}
	};
	apply(global, "global");
	apply(project, "project");
	return { config, sources, files: { global: globalFile, project: projectFile }, diagnostics };
}

/** Nearest `.pi/offload.json` from cwd upwards. */
export function findProjectConfig(cwd: string): string | undefined {
	let dir = path.resolve(cwd);
	while (true) {
		const candidate = path.join(dir, ".pi", CONFIG_FILE);
		if (existsSync(candidate)) return candidate;
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}
