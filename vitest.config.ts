import { defineConfig } from "vitest/config";

export default defineConfig({
	// demo/playground has failing tests on purpose (work for the agents).
	test: { include: ["test/**/*.test.ts"] },
});
