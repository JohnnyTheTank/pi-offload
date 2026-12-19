import { describe, expect, it } from "vitest";
import { parseModelSpec } from "../src/core/model-spec.ts";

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
