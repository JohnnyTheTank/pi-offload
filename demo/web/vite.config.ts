import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The dev server runs inside server/main.ts (middleware mode), next to the /api routes.
export default defineConfig({
	plugins: [react(), tailwindcss()],
	resolve: {
		alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
	},
	// `vite build` only checks that the app compiles (CI); the demo is served locally, one chunk is fine.
	build: { chunkSizeWarningLimit: 1500 },
});
