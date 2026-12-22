import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// demo/playground has failing tests on purpose (work for the agents).
		include: ["test/**/*.test.ts"],
		testTimeout: 30_000,
		coverage: {
			provider: "v8",
			include: ["src/**/*.ts"],
			reporter: ["text-summary", "lcov"],
			thresholds: {
				lines: 85,
				statements: 80,
				functions: 80,
				branches: 65,
				"src/core/**": { lines: 92, statements: 88, functions: 85, branches: 78 },
				"src/durable/**": { lines: 88, statements: 85, functions: 85, branches: 70 },
			},
		},
	},
});
