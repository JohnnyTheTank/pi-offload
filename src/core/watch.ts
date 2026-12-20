/**
 * Waiting without model calls: follow a file, or repeat a command, until a line matches, the
 * output changes, the time is up or someone ends the wait. The `watch` tool is built on this.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";

export const WATCH_TIMEOUT_DEFAULT_S = 600;
export const WATCH_TIMEOUT_MAX_S = 3600;
export const WATCH_EVERY_DEFAULT_S = 5;
/** What one result may hold. More matches are counted, not shown. */
export const WATCH_LINES_MAX = 40;
export const WATCH_CHARS_MAX = 6000;
/** A longer line is cut before it is matched and shown. */
const LINE_MAX = 2000;
const READ_CHUNK = 256 * 1024;
/** Bytes read per look at the file; more is read on the next look. */
const READ_PER_TICK = 4 * 1024 * 1024;
/** Output kept from one run of a command (its end). */
const COMMAND_OUTPUT_MAX = 64 * 1024;

export type WatchEnd = "match" | "change" | "timeout" | "stopped" | "aborted";

/** Where a file was read up to. Pass it to the next `watchFile` so no line is missed or repeated. */
export interface FileCursor {
	offset: number;
	ino?: number;
}

export interface WatchLimits {
	timeoutMs: number;
	/** Ends the wait with "aborted" (the task was cancelled). */
	signal?: AbortSignal;
	/** Ends the wait with "stopped" and the reason it resolves to (a message for the agent came). */
	stopped?: Promise<string>;
	/** After the first match, wait this long for more lines of the same burst. Default 400 ms. */
	settleMs?: number;
}

export interface WatchOutcome {
	end: WatchEnd;
	/** Matching lines, or for a command without a pattern its changed output. */
	lines: string[];
	/** Matching lines left out of `lines` because of the size limits. */
	dropped: number;
	/** New lines that did not match. */
	skipped: number;
	elapsedMs: number;
	/** Why a "stopped" wait ended. */
	reason?: string;
	/** Things the reader should know: the file was missing, truncated or replaced. */
	notes: string[];
	/** The last line seen that did not match; context for a timeout. */
	lastLine?: string;
	/** File: pass to the next call. */
	cursor?: FileCursor;
	/** Command: exit code of the last run, and how often it ran. */
	exitCode?: number | null;
	runs?: number;
}

/** Sleeps that end early when the wait is stopped or aborted. */
function waiter(limits: WatchLimits) {
	let ended: { end: "stopped" | "aborted"; reason?: string } | undefined;
	const listeners = new Set<() => void>();
	const finish = (end: "stopped" | "aborted", reason?: string) => {
		if (ended) return;
		ended = { end, reason };
		for (const fn of [...listeners]) fn();
	};
	const onAbort = () => finish("aborted");
	if (limits.signal?.aborted) onAbort();
	else limits.signal?.addEventListener("abort", onAbort, { once: true });
	void limits.stopped?.then(
		(reason) => finish("stopped", reason),
		() => finish("stopped"),
	);
	/** Runs `fn` when the wait ends early. Returns a function that takes it back. */
	const onEnd = (fn: () => void): (() => void) => {
		if (ended) {
			fn();
			return () => {};
		}
		listeners.add(fn);
		return () => {
			listeners.delete(fn);
		};
	};
	return {
		/** Set once the wait was stopped or aborted. A function, so the compiler does not cache it. */
		ended: () => ended,
		onEnd,
		sleep(ms: number): Promise<void> {
			return new Promise((resolve) => {
				if (ended || ms <= 0) return resolve();
				const done = () => {
					clearTimeout(timer);
					release();
					resolve();
				};
				const timer = setTimeout(done, ms);
				const release = onEnd(done);
			});
		},
		dispose() {
			limits.signal?.removeEventListener("abort", onAbort);
			listeners.clear();
		},
	};
}

/** Collects matching lines within the size limits. */
function collector(pattern: RegExp | undefined) {
	const lines: string[] = [];
	let chars = 0;
	const state = { lines, dropped: 0, skipped: 0, lastLine: undefined as string | undefined };
	return {
		state,
		add(raw: string) {
			const line = raw.length > LINE_MAX ? `${raw.slice(0, LINE_MAX)}…` : raw;
			if (pattern && !pattern.test(line)) {
				if (line.trim()) {
					state.skipped++;
					state.lastLine = line;
				}
				return;
			}
			if (!pattern && !line.trim()) return;
			if (lines.length < WATCH_LINES_MAX && chars + line.length <= WATCH_CHARS_MAX) {
				lines.push(line);
				chars += line.length;
			} else state.dropped++;
		},
		get matched() {
			return lines.length + state.dropped > 0;
		},
	};
}

const splitLines = (text: string) => text.split(/\r\n|\n|\r/);

export interface WatchFileOptions extends WatchLimits {
	/** Lines that match end the wait. Without it, any new line does. Must not have the `g` or `y` flag. */
	pattern?: RegExp;
	/** Where the last watch of this file stopped. Without it the watch starts at the end of the file. */
	cursor?: FileCursor;
	/** Without a cursor: read the file from its first line. */
	fromStart?: boolean;
	/** How often to look at the file. Default 250 ms. */
	pollMs?: number;
	/** A last line without a line break counts as a line after this long. Default 2 s. */
	idleFlushMs?: number;
}

/**
 * Follow a file like `tail -f` until a line matches. Polls instead of using `fs.watch`, which
 * misses changes on network drives and behaves differently on every platform.
 */
export async function watchFile(file: string, options: WatchFileOptions): Promise<WatchOutcome> {
	const started = Date.now();
	const pollMs = options.pollMs ?? 250;
	const settleMs = options.settleMs ?? 400;
	const idleFlushMs = options.idleFlushMs ?? 2000;
	const wait = waiter(options);
	const found = collector(options.pattern);
	const notes: string[] = [];
	const note = (text: string) => {
		if (!notes.includes(text)) notes.push(text);
	};

	let offset = options.cursor?.offset ?? -1;
	let ino = options.cursor?.ino;
	/** Bytes after the last line break: a line that is still being written. */
	let pending: Buffer = Buffer.alloc(0);
	let pendingSince = 0;
	let existed = options.cursor !== undefined;
	let matchedAt: number | undefined;

	/** Reads what is new. Returns true when more is waiting. */
	const look = async (): Promise<boolean> => {
		let handle: fs.promises.FileHandle;
		try {
			handle = await fs.promises.open(file, "r");
		} catch {
			if (existed) note("The file is gone; waiting for it to come back.");
			else note("The file does not exist yet; waiting for it.");
			// Whatever appears next is new.
			offset = 0;
			ino = undefined;
			pending = Buffer.alloc(0);
			return false;
		}
		try {
			const stat = await handle.stat();
			if (offset < 0) offset = options.fromStart ? 0 : stat.size;
			if (ino !== undefined && stat.ino !== ino) {
				note("The file was replaced (rotated); reading the new one from its start.");
				offset = 0;
				pending = Buffer.alloc(0);
			} else if (stat.size < offset + pending.length) {
				note("The file was truncated; reading it from its start.");
				offset = 0;
				pending = Buffer.alloc(0);
			}
			ino = stat.ino;
			existed = true;
			let position = offset + pending.length;
			let budget = READ_PER_TICK;
			while (position < stat.size && budget > 0) {
				const chunk = Buffer.alloc(Math.min(READ_CHUNK, stat.size - position, budget));
				const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
				if (!bytesRead) break;
				position += bytesRead;
				budget -= bytesRead;
				const data = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
				// Split at bytes: a line break never sits inside a multi-byte character.
				const lastBreak = data.lastIndexOf(0x0a);
				if (lastBreak < 0) {
					pending = data;
					// A "line" of megabytes without a break is not a line; take it as one and go on.
					if (pending.length > READ_PER_TICK) {
						found.add(pending.toString("utf8"));
						offset += pending.length;
						pending = Buffer.alloc(0);
					}
					continue;
				}
				for (const line of splitLines(data.subarray(0, lastBreak).toString("utf8"))) found.add(line);
				offset += lastBreak + 1;
				pending = data.subarray(lastBreak + 1);
			}
			if (!pending.length) pendingSince = 0;
			else if (!pendingSince) pendingSince = Date.now();
			else if (position >= stat.size && Date.now() - pendingSince >= idleFlushMs) {
				// A prompt such as "Continue? [y/N]" has no line break. Nothing came after it: take it.
				found.add(pending.toString("utf8"));
				offset += pending.length;
				pending = Buffer.alloc(0);
				pendingSince = 0;
			}
			return position < stat.size;
		} finally {
			await handle.close().catch(() => {});
		}
	};

	let end: WatchEnd;
	try {
		for (;;) {
			let more = false;
			try {
				more = await look();
			} catch (err) {
				note(`Reading failed: ${err instanceof Error ? err.message : String(err)}`);
			}
			const now = Date.now();
			if (found.matched) matchedAt ??= now;
			const early = wait.ended();
			if (early) {
				end = early.end;
				break;
			}
			if (more) continue;
			if (matchedAt !== undefined && now - matchedAt >= settleMs) {
				end = "match";
				break;
			}
			if (now - started >= options.timeoutMs) {
				end = found.matched ? "match" : "timeout";
				break;
			}
			const left = options.timeoutMs - (now - started);
			await wait.sleep(Math.min(pollMs, left, matchedAt !== undefined ? settleMs - (now - matchedAt) : pollMs));
		}
	} finally {
		wait.dispose();
	}
	return {
		end,
		...found.state,
		elapsedMs: Date.now() - started,
		reason: wait.ended()?.reason,
		notes,
		cursor: offset >= 0 ? { offset, ino } : undefined,
	};
}

export interface WatchCommandOptions extends WatchLimits {
	cwd: string;
	/** A line of the output that matches ends the wait. Without it, a change of output or exit code does. */
	pattern?: RegExp;
	/** Pause between runs. */
	everyMs: number;
	/** One run is stopped after this long. Default 30 s. */
	runTimeoutMs?: number;
	env?: NodeJS.ProcessEnv;
}

interface Run {
	output: string;
	code: number | null;
	timedOut: boolean;
}

function runOnce(
	command: string,
	options: Pick<WatchCommandOptions, "cwd" | "env">,
	onEnd: (fn: () => void) => () => void,
	runTimeoutMs: number,
): Promise<Run> {
	return new Promise((resolve) => {
		const group = process.platform !== "win32";
		const child = spawn(command, {
			cwd: options.cwd,
			env: options.env ?? process.env,
			shell: true,
			detached: group, // its own process group, so a stop reaches what the shell started
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = "";
		let timedOut = false;
		const take = (chunk: Buffer) => {
			output += chunk.toString("utf8");
			if (output.length > COMMAND_OUTPUT_MAX * 2) output = output.slice(-COMMAND_OUTPUT_MAX);
		};
		child.stdout?.on("data", take);
		child.stderr?.on("data", take);
		const kill = () => {
			try {
				if (group && child.pid) process.kill(-child.pid, "SIGKILL");
				else child.kill("SIGKILL");
			} catch {
				// Already gone.
			}
		};
		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, runTimeoutMs);
		const release = onEnd(kill);
		let settled = false;
		const done = (code: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			release();
			resolve({ output: output.slice(-COMMAND_OUTPUT_MAX), code, timedOut });
		};
		child.on("error", (err) => {
			output += `\n${err.message}`;
			done(null);
		});
		child.on("close", (code) => done(code));
	});
}

/** One run of a shell command in its own process group. `stop` kills it. */
export function runCommand(
	command: string,
	cwd: string,
	timeoutMs: number,
): { done: Promise<{ output: string; code: number | null; timedOut: boolean }>; stop: () => void } {
	let kill: (() => void) | undefined;
	const done = runOnce(
		command,
		{ cwd },
		(fn) => {
			kill = fn;
			return () => {
				kill = undefined;
			};
		},
		timeoutMs,
	);
	return { done, stop: () => kill?.() };
}

/**
 * Run a shell command again and again until its output has a matching line or, without a
 * pattern, until its output or exit code differs from the first run.
 */
export async function watchCommand(command: string, options: WatchCommandOptions): Promise<WatchOutcome> {
	const started = Date.now();
	const runTimeoutMs = options.runTimeoutMs ?? 30_000;
	const wait = waiter(options);
	const notes: string[] = [];
	let first: Run | undefined;
	let last: Run | undefined;
	let runs = 0;
	let end: WatchEnd;
	let found = collector(options.pattern);
	try {
		for (;;) {
			const early = wait.ended();
			if (early) {
				end = early.end;
				break;
			}
			const run = await runOnce(command, options, wait.onEnd, runTimeoutMs);
			const cut = wait.ended();
			if (cut) {
				end = cut.end;
				break;
			}
			runs++;
			last = run;
			if (run.timedOut) {
				const text = `A run took longer than ${Math.round(runTimeoutMs / 1000)}s and was stopped. Use a command that returns quickly.`;
				if (!notes.includes(text)) notes.push(text);
			}
			found = collector(options.pattern);
			for (const line of splitLines(run.output)) found.add(line);
			if (options.pattern) {
				if (found.matched) {
					end = "match";
					break;
				}
			} else if (!first) first = run;
			else if (run.output !== first.output || run.code !== first.code) {
				end = "change";
				break;
			}
			const left = options.timeoutMs - (Date.now() - started);
			if (left <= 0) {
				end = "timeout";
				break;
			}
			await wait.sleep(Math.min(options.everyMs, left));
		}
	} finally {
		wait.dispose();
	}
	const shown = end === "match" || end === "change";
	return {
		end,
		lines: shown ? found.state.lines : [],
		dropped: shown ? found.state.dropped : 0,
		skipped: 0,
		lastLine: options.pattern ? found.state.lastLine : splitLines(last?.output.trimEnd() ?? "").at(-1) || undefined,
		elapsedMs: Date.now() - started,
		reason: wait.ended()?.reason,
		notes,
		exitCode: last?.code,
		runs,
	};
}

/**
 * Wait for nothing but a message: until the wait is stopped (a message for the agent arrived),
 * aborted or the time is up. For an agent that has asked something and has nothing else to do.
 */
export async function waitForMessage(limits: WatchLimits): Promise<WatchOutcome> {
	const started = Date.now();
	const wait = waiter(limits);
	try {
		await wait.sleep(limits.timeoutMs);
	} finally {
		wait.dispose();
	}
	const early = wait.ended();
	return {
		end: early?.end ?? "timeout",
		lines: [],
		dropped: 0,
		skipped: 0,
		elapsedMs: Date.now() - started,
		reason: early?.reason,
		notes: [],
	};
}

/** Build the pattern of a watch. Throws with a message for the model when it is not a valid regex. */
export function watchPattern(source: string | undefined, ignoreCase = false): RegExp | undefined {
	if (!source) return undefined;
	try {
		return new RegExp(source, ignoreCase ? "i" : "");
	} catch (err) {
		throw new Error(`"${source}" is not a valid regular expression: ${err instanceof Error ? err.message : err}`);
	}
}

const seconds = (ms: number) => `${Math.max(0, Math.round(ms / 1000))}s`;

/** The result of a watch as text for the model. `target` names the file or command. */
export function describeWatch(
	outcome: WatchOutcome,
	target: string,
	kind: "file" | "command" | "message",
	hasPattern = true,
): string {
	if (kind === "message") {
		const waited = seconds(outcome.elapsedMs);
		if (outcome.end === "stopped") {
			const reason = outcome.reason ?? "a message for you arrived";
			return `${reason[0]?.toUpperCase()}${reason.slice(1)} after ${waited} of waiting. Read it and go on.`;
		}
		if (outcome.end === "aborted") return `Waiting was cancelled after ${waited}.`;
		return `No message arrived within ${waited}. If you wait for the answer to a question, finish now with everything you have and name the open question in your report: the answer will continue you later.`;
	}
	const out: string[] = [];
	const total = outcome.lines.length + outcome.dropped;
	const others = outcome.skipped ? ` (${outcome.skipped} other new line${outcome.skipped === 1 ? "" : "s"})` : "";
	const again =
		kind === "file"
			? "To keep watching, call watch again: it continues after these lines."
			: "To keep watching, call watch again.";
	const body = () => {
		out.push(...outcome.lines);
		if (outcome.dropped) out.push(`… and ${outcome.dropped} more matching lines, not shown.`);
	};
	switch (outcome.end) {
		case "match":
			out.push(
				`${total} ${kind === "file" ? "new " : ""}matching line${total === 1 ? "" : "s"} in ${target} after ${seconds(outcome.elapsedMs)}${others}:`,
			);
			body();
			out.push(again);
			break;
		case "change":
			out.push(
				`The output of ${target} changed after ${seconds(outcome.elapsedMs)} (run ${outcome.runs}, exit code ${outcome.exitCode ?? "none"}). It is now:`,
			);
			body();
			if (!total) out.push("(no output)");
			out.push(again);
			break;
		case "timeout":
			out.push(
				kind === "command" && outcome.runs !== undefined
					? `Nothing ${hasPattern ? "matched" : "changed"} in ${target} within ${seconds(outcome.elapsedMs)} (${outcome.runs} runs, last exit code ${outcome.exitCode ?? "none"}).`
					: `Nothing matched in ${target} within ${seconds(outcome.elapsedMs)}${others}.`,
			);
			if (outcome.lastLine) out.push(`Last line: ${outcome.lastLine}`);
			out.push("Call watch again to keep watching, or finish if the time you were given is over.");
			break;
		case "stopped":
			out.push(
				`Stopped watching ${target} after ${seconds(outcome.elapsedMs)}: ${outcome.reason ?? "a message for you arrived"}. Read it first.`,
			);
			if (total) {
				out.push(`Matching lines until then${others}:`);
				body();
			}
			out.push("Then call watch again if you should keep watching.");
			break;
		case "aborted":
			out.push(`Watching ${target} was cancelled after ${seconds(outcome.elapsedMs)}.`);
			if (total) body();
			break;
	}
	out.push(...outcome.notes);
	return out.join("\n");
}
