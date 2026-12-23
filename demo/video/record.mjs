/**
 * Records docs/assets/demo.mp4 and demo.webp: pi's real TUI in a pseudo-terminal, with pi-offload and
 * the scripted models of model.ts, on a copy of demo/playground. No API key, no cost.
 *
 *   npm install --prefix demo/video && npm run demo:video
 *
 * Needs rsvg-convert, ffmpeg and img2webp (librsvg, ffmpeg and webp in Homebrew).
 * PI_OFFLOAD_DEMO_EXTENSION records another build, e.g. the unpacked npm package.
 */
import { execFile, execFileSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import xterm from "@xterm/headless";
import pty from "node-pty";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..", "..");
const assets = path.join(root, "docs", "assets");
const extension = process.env.PI_OFFLOAD_DEMO_EXTENSION ?? path.join(root, "src", "index.ts");
const pi = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
const [COLS, ROWS] = [104, 32];
const [BG, FG] = ["#1b1d26", "#e2e2e6"];
const ANSI =
	"#1b1d26 #f7768e #9ece6a #e0af68 #7aa2f7 #bb9af7 #7dcfff #c0caf5 #565f89 #ff7a93 #b9f27c #ff9e64 #7da6ff #c0a0ff #a4daff #ffffff".split(
		" ",
	);

// npm does not keep the execute bit of node-pty's helper.
const prebuilds = path.join(here, "node_modules", "node-pty", "prebuilds");
for (const dir of existsSync(prebuilds) ? readdirSync(prebuilds) : []) {
	const helper = path.join(prebuilds, dir, "spawn-helper");
	if (existsSync(helper)) chmodSync(helper, 0o755);
}

// --- a clean home for pi and a copy of the playground ----------------------------------------
const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pi-offload-video-")));
process.on("exit", () => process.env.KEEP_FRAMES || rmSync(temp, { recursive: true, force: true }));
const project = path.join(temp, "textstats");
const agentDir = path.join(temp, "agent");
const frameDir = path.join(temp, "frames");
cpSync(path.join(root, "demo", "playground"), project, { recursive: true });
for (const dir of [agentDir, frameDir]) mkdirSync(dir);
writeFileSync(
	path.join(agentDir, "settings.json"),
	JSON.stringify({ theme: "dark", quietStartup: true, defaultProjectTrust: "always" }),
);
writeFileSync(path.join(agentDir, "offload.json"), JSON.stringify({ subagentModel: "scripted/worker" }));

// --- record ------------------------------------------------------------------------------------
const args = ["--no-extensions", "-e", path.join(here, "model.ts"), "-e", extension, "--model", "scripted/main"];
const env = {
	PATH: process.env.PATH,
	HOME: temp,
	TERM: "xterm-256color",
	COLORTERM: "truecolor",
	LANG: "en_US.UTF-8",
	PI_CODING_AGENT_DIR: agentDir,
	PI_SKIP_VERSION_CHECK: "1", // not PI_OFFLINE: pi may have to download fd and rg into the clean home
};
function startPi() {
	const term = new xterm.Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
	const child = pty.spawn(process.execPath, [pi, ...args], {
		cols: COLS,
		rows: ROWS,
		cwd: project,
		name: env.TERM,
		env,
	});
	child.onData((data) => term.write(data));
	term.onData((data) => child.write(data)); // answers to pi's terminal queries
	return { term, child };
}

let { term, child } = startPi();
const frames = [];
let recording = false;
const snap = () => {
	const lines = readScreen(term);
	const key = JSON.stringify(lines);
	if (recording && frames.at(-1)?.key !== key) frames.push({ at: Date.now(), key, lines });
};
const sampler = setInterval(snap, 80);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const screen = () =>
	readScreen(term)
		.map((runs) => runs.map((r) => r.text).join(""))
		.join("\n");
async function until(text, timeout = 25_000) {
	const end = Date.now() + timeout;
	while (!screen().includes(text)) {
		if (Date.now() > end) throw new Error(`"${text}" did not show up. Screen:\n${screen()}`);
		await sleep(50);
	}
}
async function type(text) {
	for (const char of text) {
		child.write(char);
		await sleep(28);
	}
	await sleep(350);
	child.write("\r");
}

try {
	// The first start downloads what is missing and says so; record the second one.
	await until("200k");
	await sleep(2000);
	while (/Downloading/.test(screen()) && !/installed to/.test(screen())) await sleep(200);
	child.kill();
	({ term, child } = startPi());
	await until("200k");
	await sleep(700);
	recording = true;
	await sleep(600);
	await type("Fix the failing tests, and check whether the README covers the code");
	await until("I'm free");
	await sleep(700);
	await type("Meanwhile: how does topWords order words with the same count?");
	await until("compares only the counts");
	await sleep(900);
	child.write("\x1bo"); // Alt+O: the task browser
	await until("Background tasks");
	await sleep(1300);
	child.write("\r");
	await sleep(1300);
	child.write("s");
	await sleep(300);
	await type("keep the exported names as they are");
	await until("Understood");
	await sleep(3200);
	child.write("\x1b");
	await sleep(900);
	child.write("\x1b");
	await until("pi-offload ran it to check");
	await sleep(3000);
	snap();
} finally {
	clearInterval(sampler);
	child.kill();
}
const stopped = Date.now();

// --- frames → PNG → mp4, webp -----------------------------------------------------------------
console.log(`${frames.length} frames, ${((stopped - frames[0].at) / 1000).toFixed(1)} s`);
const run = promisify(execFile);
const png = (i) => path.join(frameDir, `${String(i).padStart(4, "0")}.png`);
const queue = frames.map((frame, i) => ({ frame, i }));
await Promise.all(
	Array.from({ length: 4 }, async () => {
		for (let job = queue.shift(); job; job = queue.shift()) {
			const svg = png(job.i).replace(/png$/, "svg");
			writeFileSync(svg, toSvg(job.frame.lines));
			await run("rsvg-convert", ["-z", "1.5", "-o", png(job.i), svg]);
		}
	}),
);
const seconds = frames.map((f, i) => ((frames[i + 1]?.at ?? stopped) - f.at) / 1000);
const list = path.join(temp, "list.txt");
writeFileSync(
	list,
	`${frames.map((_f, i) => `file '${png(i)}'\nduration ${seconds[i].toFixed(3)}`).join("\n")}\nfile '${png(frames.length - 1)}'\n`,
);
const ffmpeg = ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list];
const even = "scale=trunc(iw/2)*2:trunc(ih/2)*2:flags=lanczos,fps=25,format=yuv420p";
const mp4 = ["-vf", even, "-c:v", "libx264", "-preset", "slow", "-crf", "22", "-movflags", "+faststart"];
execFileSync("ffmpeg", [...ffmpeg, ...mp4, path.join(assets, "demo.mp4")], { stdio: "inherit" });
execFileSync("img2webp", [
	"-loop",
	"0",
	"-lossy",
	"-q",
	"70",
	"-m",
	"4",
	...frames.flatMap((_f, i) => ["-d", String(Math.max(20, Math.round(seconds[i] * 1000))), png(i)]),
	"-o",
	path.join(assets, "demo.webp"),
]);
if (process.env.KEEP_FRAMES) console.log(`frames: ${frameDir}`);
console.log("wrote docs/assets/demo.mp4 and docs/assets/demo.webp");
process.exit(0);

// --- terminal → SVG ---------------------------------------------------------------------------

/** The visible screen as runs of cells with the same style. */
function readScreen(terminal) {
	const buffer = terminal.buffer.active;
	const rows = [];
	for (let y = 0; y < ROWS; y++) {
		const line = buffer.getLine(buffer.viewportY + y);
		const runs = [];
		for (let x = 0; line && x < COLS; x++) {
			const cell = line.getCell(x);
			if (!cell || cell.getWidth() === 0) continue;
			let fg = color(cell.isFgRGB(), cell.isFgPalette(), cell.getFgColor());
			let bg = color(cell.isBgRGB(), cell.isBgPalette(), cell.getBgColor());
			if (cell.isInverse()) [fg, bg] = [bg ?? BG, fg ?? FG];
			const style = [fg ?? FG, bg ?? "", cell.isBold() ? 1 : 0, cell.isItalic() ? 1 : 0, cell.isDim() ? 1 : 0].join(
				"|",
			);
			const last = runs.at(-1);
			const text = cell.getChars() || " ";
			if (last?.style === style) {
				last.text += text;
				last.width += cell.getWidth();
			} else runs.push({ x, width: cell.getWidth(), style, text });
		}
		rows.push(runs);
	}
	return rows;
}

function color(rgb, palette, value) {
	if (rgb) return `#${value.toString(16).padStart(6, "0")}`;
	if (!palette) return undefined;
	if (value < 16) return ANSI[value];
	if (value >= 232) return `rgb(${Array(3).fill(8 + (value - 232) * 10)})`;
	const level = (n) => (n ? 55 + n * 40 : 0);
	const n = value - 16;
	return `rgb(${level(Math.floor(n / 36))},${level(Math.floor(n / 6) % 6)},${level(n % 6)})`;
}

function toSvg(rows) {
	const [charW, lineH, pad, bar] = [8.4, 18, 16, 30];
	const w = Math.round(COLS * charW + pad * 2);
	const h = bar + pad / 2 + ROWS * lineH + pad;
	const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	const out = [];
	rows.forEach((runs, y) => {
		const top = bar + pad / 2 + y * lineH;
		for (const { x, width, style, text } of runs) {
			const [fg, bg, bold, italic, dim] = style.split("|");
			const left = pad + x * charW;
			if (bg)
				out.push(`<rect x="${left}" y="${top}" width="${width * charW + 0.3}" height="${lineH + 0.3}" fill="${bg}"/>`);
			if (!text.trim()) continue;
			const more = `${bold === "1" ? ' font-weight="700"' : ""}${italic === "1" ? ' font-style="italic"' : ""}${dim === "1" ? ' opacity="0.6"' : ""}`;
			out.push(`<text x="${left}" y="${top + 13}" fill="${fg}"${more} xml:space="preserve">${esc(text)}</text>`);
		}
	});
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" font-family="Menlo,'DejaVu Sans Mono',monospace" font-size="13.95">
<rect width="${w}" height="${h}" fill="${BG}"/>
<circle cx="20" cy="16" r="6" fill="#ff5f57"/><circle cx="40" cy="16" r="6" fill="#febc2e"/><circle cx="60" cy="16" r="6" fill="#28c840"/>
<text x="${w / 2}" y="20" text-anchor="middle" fill="#8b8fa3" font-size="12">pi with pi-offload</text>
${out.join("\n")}
</svg>`;
}
