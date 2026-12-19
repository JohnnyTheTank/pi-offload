import type { AnyModel, ThinkingLevel } from "./types.ts";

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
export function resolveModelSpec(
	spec: string,
	find: (provider: string, id: string) => AnyModel | undefined,
): { model: AnyModel; thinkingLevel?: ThinkingLevel } {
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
