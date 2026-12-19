/**
 * Renders the real task browser component to SVG (and PNG) for the README. Uses pi's dark theme,
 * fake subagent sessions and a fixed clock, so the pictures are reproducible.
 *
 *   npm run screenshots
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { TaskManager } from "../src/core/task-manager.ts";
import type { SubagentEvent, SubagentHandle } from "../src/core/types.ts";
import { TaskBrowser } from "../src/tui/browser.ts";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "docs", "assets");
const piDist = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist");

// pi does not export its theme loader; this script only runs in this repo.
const themeModule = await import(pathToFileURL(path.join(piDist, "modes", "interactive", "theme", "theme.js")).href);
const theme: Theme = themeModule.loadThemeFromPath(
	path.join(piDist, "modes", "interactive", "theme", "dark.json"),
	"truecolor",
);

// --- a reproducible scenario ---------------------------------------------------------------
let now = Date.parse("2026-12-19T10:00:00Z");
Date.now = () => now;
const emits = new Map<string, (e: SubagentEvent) => void>();
const tasks = new TaskManager({
	maxConcurrent: 3,
	createSession: async (task, _spec, emit) => {
		emits.set(task.id, emit);
		const handle: SubagentHandle = {
			prompt: async () => {},
			steer: async () => {},
			abort: async () => emit({ type: "settled", aborted: true }),
			dispose: () => {},
		};
		return handle;
	},
});
const usage = (input: number, output: number, cost: number) => ({
	provider: "anthropic",
	model: "claude-sonnet-5-5",
	usage: {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	},
});
const tick = async (ms: number) => {
	now += ms;
	await new Promise((r) => setImmediate(r));
};
const spec = (title: string, prompt: string, extra = {}) => ({ title, prompt, cwd: "/work/shop", ...extra });

tasks.start(
	spec("Map the checkout flow", "Find every module involved in checkout and explain the data flow.", {
		agent: "scout",
	}),
);
await tick(500);
tasks.start(spec("Fix failing cart tests", "Make `npm test` pass in packages/cart. Do not change the tests."));
await tick(500);
tasks.start(spec("Add CSV export", "Add a CSV export for orders with tests.", { isolation: "none" }));
await tick(300);
const e1 = emits.get("t1")!;
const e2 = emits.get("t2")!;
const e3 = emits.get("t3")!;

e1({ type: "tool_start", name: "grep", summary: "checkout" });
e1({ type: "tool_end", name: "grep", isError: false, text: "src/checkout/index.ts:14" });
e1({ type: "turn", text: "", usage: usage(18_200, 900, 0.07) });
await tick(42_000);
e1({ type: "settled", aborted: false, text: "Checkout runs through 4 modules: …" });

e2({ type: "tool_start", name: "bash", summary: "npm test -w packages/cart" });
e2({ type: "tool_end", name: "bash", isError: true, text: "3 failing: totals with discounts round down" });
e2({
	type: "turn",
	text: "Three tests fail. All of them involve discounts, so I'll start in `applyDiscount`.",
	usage: usage(24_000, 1_400, 0.11),
});
e2({ type: "tool_start", name: "read", summary: "packages/cart/src/discount.ts" });
e2({ type: "tool_end", name: "read", isError: false, text: "export function applyDiscount(total, pct) {" });
e2({
	type: "turn",
	text: "`applyDiscount` uses `Math.floor` on cents. The tests expect banker's rounding.",
	usage: usage(31_000, 800, 0.09),
});
await tasks.steer("t2", "Keep the public API unchanged.", "user");
e2({ type: "tool_start", name: "edit", summary: "packages/cart/src/discount.ts" });
e2({ type: "tool_end", name: "edit", isError: false, text: "Applied 1 edit" });
e2({ type: "tool_start", name: "bash", summary: "npm test -w packages/cart" });
await tick(20_000);

e3({ type: "tool_start", name: "mcp__linear__get_issue", summary: "SHOP-142" });
e3({ type: "tool_end", name: "mcp__linear__get_issue", isError: false, text: "CSV export for orders" });
e3({ type: "turn", text: "", usage: usage(9_000, 300, 0.03) });
e3({ type: "tool_start", name: "write", summary: "src/orders/export-csv.ts" });
tasks.start(spec("Review the discount fix", "Review the change in packages/cart.", { agent: "reviewer" }));
await tick(8_000);

// --- render ----------------------------------------------------------------------------------
const tui = { requestRender: () => {}, terminal: { rows: 30 } } as unknown as TUI;
const WIDTH = 96;
const list = new TaskBrowser(tasks, tui, theme, () => {}); // selects t2, the first active task
const listLines = list.render(WIDTH);
list.handleInput("\r");
const detailLines = list.render(WIDTH);
list.dispose();

// --- ANSI → SVG ------------------------------------------------------------------------------
const BG = "#1b1d26";
const FG = "#e2e2e6";
const CHAR_W = 8.4;
const LINE_H = 19;
const PAD = 18;
const BAR = 30;

function esc(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function lineToSpans(line: string): string {
	let fg = FG;
	let bold = false;
	let inverse = false;
	let html = "";
	// Strip the cursor marker (APC) and OSC sequences.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal escape sequences
	const clean = line.replace(/\x1b_[^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
	// biome-ignore lint/suspicious/noControlCharactersInRegex: matches SGR escape sequences
	const parts = clean.split(/(\x1b\[[0-9;]*m)/);
	for (const part of parts) {
		// biome-ignore lint/suspicious/noControlCharactersInRegex: matches one SGR escape sequence
		const m = part.match(/^\x1b\[([0-9;]*)m$/);
		if (m) {
			const codes = (m[1] || "0").split(";").map(Number);
			for (let i = 0; i < codes.length; i++) {
				const c = codes[i]!;
				if (c === 0) {
					fg = FG;
					bold = false;
					inverse = false;
				} else if (c === 1) bold = true;
				else if (c === 22) bold = false;
				else if (c === 7) inverse = true;
				else if (c === 27) inverse = false;
				else if (c === 39) fg = FG;
				else if (c === 38 && codes[i + 1] === 2) {
					fg = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`;
					i += 4;
				}
			}
			continue;
		}
		if (!part) continue;
		const style = inverse ? `fill="${BG}" style="paint-order:stroke" stroke="${fg}" stroke-width="10"` : `fill="${fg}"`;
		html += `<tspan ${style}${bold ? ' font-weight="700"' : ""}>${esc(part)}</tspan>`;
	}
	return html;
}

function toSvg(lines: readonly string[], title: string, description: string): string {
	const cols = WIDTH;
	const w = Math.round(cols * CHAR_W + PAD * 2);
	const h = BAR + PAD + lines.length * LINE_H + PAD;
	const rows = lines
		.map(
			(l, i) =>
				`<text x="${PAD}" y="${BAR + PAD + (i + 1) * LINE_H - 5}" xml:space="preserve">${lineToSpans(l)}</text>`,
		)
		.join("\n");
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" font-family="'JetBrains Mono','SF Mono',Menlo,Consolas,monospace" font-size="14">
<title>${esc(description)}</title>
<rect width="${w}" height="${h}" rx="10" fill="${BG}"/>
<circle cx="20" cy="16" r="6" fill="#ff5f57"/><circle cx="40" cy="16" r="6" fill="#febc2e"/><circle cx="60" cy="16" r="6" fill="#28c840"/>
<text x="${w / 2}" y="20" text-anchor="middle" fill="#8b8fa3" font-size="12">${esc(title)}</text>
${rows}
</svg>
`;
}

const files: [string, readonly string[], string, string][] = [
	["task-browser.svg", listLines, "pi · /tasks", "pi-offload task browser listing four background tasks"],
	["transcript.svg", detailLines, "pi · /tasks → t2", "Live transcript of a background task in pi-offload"],
];
for (const [name, lines, title, description] of files) {
	const file = path.join(out, name);
	writeFileSync(file, toSvg(lines, title, description));
	console.log(`wrote ${path.relative(root, file)}`);
}
try {
	execFileSync("rsvg-convert", [
		"-z",
		"2",
		"-o",
		path.join(out, "task-browser.png"),
		path.join(out, "task-browser.svg"),
	]);
	console.log("wrote docs/assets/task-browser.png");
} catch {
	console.log("rsvg-convert not found: PNG not updated");
}
await tasks.shutdown();
