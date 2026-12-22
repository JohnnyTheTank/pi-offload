import type { ThinkingLevel } from "./types.ts";

export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface ModelSpec {
	provider: string;
	id: string;
	thinkingLevel?: ThinkingLevel;
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

/** Parses "provider/id" or "provider/id:thinking", e.g. "anthropic/claude-sonnet-5-5:medium". */
export function parseModelSpec(spec: string): ModelSpec {
	const s = spec.trim();
	let thinkingLevel: ThinkingLevel | undefined;
	let rest = s;
	const colon = s.lastIndexOf(":");
	if (colon > s.indexOf("/")) {
		const level = s.slice(colon + 1);
		if (!isThinkingLevel(level)) {
			throw new Error(`Unknown thinking level "${level}" in "${spec}". Use one of ${THINKING_LEVELS.join(", ")}.`);
		}
		thinkingLevel = level;
		rest = s.slice(0, colon);
	}
	const slash = rest.indexOf("/");
	if (slash <= 0 || slash === rest.length - 1) throw new Error(`Invalid model "${spec}". Use provider/id[:thinking].`);
	return { provider: rest.slice(0, slash), id: rest.slice(slash + 1), thinkingLevel };
}

/** Resolves a spec string with a model lookup (ModelRegistry.find or ModelRuntime.getModel). */
export function resolveModelSpec<TModel>(
	spec: string,
	find: (provider: string, id: string) => TModel | undefined,
): { model: TModel; thinkingLevel?: ThinkingLevel } {
	const parsed = parseModelSpec(spec);
	const model = find(parsed.provider, parsed.id);
	if (!model) throw new Error(`Unknown model "${parsed.provider}/${parsed.id}".`);
	return { model, thinkingLevel: parsed.thinkingLevel };
}

/** How much model a task needs. The dispatcher picks one per task; config maps each to a model. */
export const MODEL_TIERS = ["fast", "standard", "strong"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

export function isModelTier(value: unknown): value is ModelTier {
	return typeof value === "string" && (MODEL_TIERS as readonly string[]).includes(value);
}

/**
 * Thinking level of a tier that has no model of its own: the default model thinks less for
 * `fast` (at most "low") and more for `strong` (at least "high").
 */
export function tierThinking(tier: ModelTier, base: ThinkingLevel | undefined): ThinkingLevel | undefined {
	if (tier === "standard") return base;
	const rank = (level: ThinkingLevel) => THINKING_LEVELS.indexOf(level);
	const current = base ?? "medium";
	if (tier === "fast") return rank(current) > rank("low") ? "low" : current;
	return rank(current) < rank("high") ? "high" : current;
}

/** Model and thinking level of a task. */
export interface ModelChoice<TModel> {
	model?: TModel;
	thinkingLevel?: ThinkingLevel;
}

export interface ModelRequest<TModel> {
	/** What the main agent runs on: the default. */
	main: ModelChoice<TModel>;
	/** The configured default for subagents: a spec string or a model. */
	configured?: TModel | string;
	/** Model per tier, from the configuration. */
	tiers: Partial<Record<ModelTier, string>>;
	/** What the agent file pins. */
	agent?: { model?: string; thinking?: ThinkingLevel; tier?: ModelTier };
	/** What the call asks for. */
	input: { model?: string; thinking?: ThinkingLevel; tier?: ModelTier };
}

/**
 * The model a task runs on. Lowest to highest precedence: the main agent's, the configured default,
 * the tier, what the agent file pins, the call. Throws when a named model does not exist.
 */
export function chooseModel<TModel extends object>(
	request: ModelRequest<TModel>,
	find: (provider: string, id: string) => TModel | undefined,
): ModelChoice<TModel> {
	const choice: ModelChoice<TModel> = { ...request.main };
	const apply = (value: TModel | string | undefined) => {
		if (!value) return;
		if (typeof value !== "string") {
			choice.model = value;
			return;
		}
		const resolved = resolveModelSpec(value, find);
		choice.model = resolved.model;
		if (resolved.thinkingLevel) choice.thinkingLevel = resolved.thinkingLevel;
	};
	const { agent, input } = request;
	apply(request.configured);
	const tier = input.tier ?? agent?.tier ?? "standard";
	const tierModel = request.tiers[tier];
	if (tierModel) apply(tierModel);
	else choice.thinkingLevel = tierThinking(tier, choice.thinkingLevel);
	apply(agent?.model);
	if (agent?.thinking) choice.thinkingLevel = agent.thinking;
	apply(input.model);
	if (input.thinking) choice.thinkingLevel = input.thinking;
	return choice;
}
