import { describe, expect, it } from "vitest";
import { isModelTier, parseModelSpec, tierThinking } from "../src/core/model-spec.ts";

describe("tierThinking", () => {
	it("thinks less on fast and more on strong when a tier has no model of its own", () => {
		expect(tierThinking("standard", "medium")).toBe("medium");
		expect(tierThinking("standard", undefined)).toBeUndefined();
		expect(tierThinking("fast", "high")).toBe("low");
		expect(tierThinking("fast", undefined)).toBe("low");
		// Never more than the default on fast, never less on strong.
		expect(tierThinking("fast", "off")).toBe("off");
		expect(tierThinking("strong", "low")).toBe("high");
		expect(tierThinking("strong", "max")).toBe("max");
		expect(isModelTier("fast")).toBe(true);
		expect(isModelTier("turbo")).toBe(false);
	});
});

describe("parseModelSpec", () => {
	it("parses provider/id with optional thinking level", () => {
		expect(parseModelSpec("anthropic/claude-sonnet-5-5:medium")).toEqual({
			provider: "anthropic",
			id: "claude-sonnet-5-5",
			thinkingLevel: "medium",
		});
		expect(parseModelSpec("google/gemini-4-neon")).toEqual({
			provider: "google",
			id: "gemini-4-neon",
			thinkingLevel: undefined,
		});
		expect(parseModelSpec("openrouter/meta/llama-5:off").id).toBe("meta/llama-5");
	});

	it("rejects bad input", () => {
		expect(() => parseModelSpec("sonnet")).toThrow(/provider\/id/);
		expect(() => parseModelSpec("anthropic/claude:turbo")).toThrow(/thinking level/);
	});
});
