/**
 * The machine a task works on: programs, a shell and a few file operations. Worktrees, `verify` and
 * `watch` use nothing else of it, so an engine whose tasks work elsewhere (another machine, a
 * container) passes its own. Paths are absolute.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface ProgramResult {
	stdout: string;
	stderr: string;
	code: number;
}

/** What one run of a shell command came to. `code` is null when it could not start or was killed. */
export interface ShellResult {
	/** The end of stdout and stderr, in the order they came. */
	output: string;
	code: number | null;
	timedOut: boolean;
}

export interface ShellRun {
	done: Promise<ShellResult>;
	/** Kills the command and everything it started. */
	stop: () => void;
}

/** A file opened for reading. All reads see this file, also when its path names another one by now. */
export interface OpenFile {
	size: number;
	/** Tells this file from another one that took its name (a rotated log). Undefined: the machine cannot tell. */
	id?: number;
	/** Up to `length` bytes at `offset`; fewer only at the end of the file. */
	read(offset: number, length: number): Promise<Uint8Array>;
	close(): Promise<void>;
}

export interface WorkHost {
	/** Runs a program without a shell. Never rejects: a program that is missing has a `code` other than 0. */
	run(program: readonly string[], options: { cwd: string; env?: Record<string, string> }): Promise<ProgramResult>;
	/** Runs a shell command and keeps the end of its output. */
	shell(command: string, options: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv }): ShellRun;
	/** Opens a file for reading. Rejects when there is none. */
	open(file: string): Promise<OpenFile>;
	exists(file: string): Promise<boolean>;
	/** Creates a directory and its parents. */
	mkdir(dir: string): Promise<void>;
	copyFile(from: string, to: string): Promise<void>;
	/** Writes a text file, replacing one that is there. Its directory must exist. */
	writeFile(file: string, text: string): Promise<void>;
	/** Creates a new directory for temporary files. */
	tempDir(prefix: string): Promise<string>;
	/** The directory temporary files go to. */
	tempRoot(): Promise<string>;
	/** Removes a file or a directory with everything in it. */
	remove(target: string): Promise<void>;
}

/** Output kept from one run of a shell command (its end). */
export const SHELL_OUTPUT_MAX = 64 * 1024;

/** This machine, through Node. */
export const nodeHost: WorkHost = {
	run: ([program = "", ...args], { cwd, env }) =>
		new Promise((resolve) => {
			execFile(
				program,
				args,
				{ cwd, maxBuffer: 16 * 1024 * 1024, env: env ? { ...process.env, ...env } : process.env },
				(error, stdout, stderr) => {
					const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
					resolve({
						stdout: String(stdout),
						stderr: String(stderr) || (error && code !== 0 ? error.message : ""),
						code,
					});
				},
			);
		}),
	shell: runShell,
	async open(file) {
		const handle = await open(file, "r");
		const close = () => handle.close().catch(() => {});
		try {
			const stat = await handle.stat();
			return {
				size: stat.size,
				id: stat.ino,
				async read(offset, length) {
					const chunk = Buffer.alloc(length);
					const { bytesRead } = await handle.read(chunk, 0, length, offset);
					return chunk.subarray(0, bytesRead);
				},
				close,
			};
		} catch (err) {
			await close();
			throw err;
		}
	},
	exists: async (file) => existsSync(file),
	mkdir: async (dir) => {
		await mkdir(dir, { recursive: true });
	},
	copyFile,
	writeFile: (file, text) => writeFile(file, text, "utf8"),
	tempDir: (prefix) => mkdtemp(path.join(os.tmpdir(), prefix)),
	tempRoot: async () => os.tmpdir(),
	remove: (target) => rm(target, { recursive: true, force: true }),
};

function runShell(command: string, options: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv }): ShellRun {
	const group = process.platform !== "win32";
	const child = spawn(command, {
		cwd: options.cwd,
		env: options.env ?? process.env,
		shell: true,
		detached: group, // its own process group, so a stop reaches what the shell started
		stdio: ["ignore", "pipe", "pipe"],
	});
	const stop = () => {
		try {
			if (group && child.pid) process.kill(-child.pid, "SIGKILL");
			else child.kill("SIGKILL");
		} catch {
			// Already gone.
		}
	};
	const done = new Promise<ShellResult>((resolve) => {
		let output = "";
		let timedOut = false;
		const take = (chunk: Buffer) => {
			output += chunk.toString("utf8");
			if (output.length > SHELL_OUTPUT_MAX * 2) output = output.slice(-SHELL_OUTPUT_MAX);
		};
		child.stdout?.on("data", take);
		child.stderr?.on("data", take);
		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, options.timeoutMs);
		const end = (code: number | null) => {
			clearTimeout(timer);
			resolve({ output: output.slice(-SHELL_OUTPUT_MAX), code, timedOut });
		};
		child.on("error", (err) => {
			output += `\n${err.message}`;
			end(null);
		});
		child.on("close", end);
	});
	return { done, stop };
}

/** One run of a shell command on this machine, in its own process group. `stop` kills it. */
export function runCommand(command: string, cwd: string, timeoutMs: number): ShellRun {
	return nodeHost.shell(command, { cwd, timeoutMs });
}
