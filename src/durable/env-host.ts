/** The machine of a durable session's environment, as the core's worktrees, checks and watches use it. */
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { type ProgramResult, SHELL_OUTPUT_MAX, type ShellResult, type WorkHost } from "../core/host.ts";
import type { Context, Runtime } from "./runtime.ts";

type Result<T> = { ok: true; value: T } | { ok: false; error: Error };

function value<T>(result: Result<T>): T {
	if (!result.ok) throw result.error;
	return result.value;
}

/** `context` bounds every operation: when it is aborted, a running command is killed. */
export function envHost(env: ExecutionEnv, context: Context, withAbortSignal: Runtime["withAbortSignal"]): WorkHost {
	const host: WorkHost = {
		async run(program, options) {
			const out: ProgramResult = { stdout: "", stderr: "", code: 1 };
			const r = await env.exec(
				program,
				{
					...options,
					onOutput: (text, _context, { stream }) => {
						out[stream] += text;
					},
				},
				context,
			);
			if (r.ok) out.code = r.value.exitCode;
			else out.stderr ||= r.error.message;
			return out;
		},
		shell(command, { cwd, timeoutMs, env: vars }) {
			const stop = new AbortController();
			let output = "";
			const environment = vars && Object.fromEntries(Object.entries(vars).filter((e): e is [string, string] => !!e[1]));
			const done = env
				.exec(
					command,
					{
						cwd,
						env: environment,
						timeout: Math.max(0.001, timeoutMs / 1000),
						onOutput: (text) => {
							output += text;
							if (output.length > SHELL_OUTPUT_MAX * 2) output = output.slice(-SHELL_OUTPUT_MAX);
						},
					},
					withAbortSignal(stop.signal, context),
				)
				.then((r): ShellResult => {
					const timedOut = !r.ok && r.error.code === "timeout";
					if (!r.ok && !timedOut && r.error.code !== "aborted") output += `\n${r.error.message}`;
					return { output: output.slice(-SHELL_OUTPUT_MAX), code: r.ok ? r.value.exitCode : null, timedOut };
				});
			return { done, stop: () => stop.abort() };
		},
		async open(file) {
			const reader = value(await env.openBinaryReader(file, undefined, context));
			const close = () => reader.close(context).catch(() => {});
			try {
				const { size } = value(await reader.info(context));
				// An environment has no file number: a file that was replaced shows only by being shorter.
				return { size, read: async (offset, length) => value(await reader.read(offset, length, context)), close };
			} catch (err) {
				await close();
				throw err;
			}
		},
		exists: async (file) => value(await env.exists(file, context)),
		mkdir: async (dir) => value(await env.createDir(dir, { recursive: true }, context)),
		copyFile: async (from, to) =>
			value(await env.writeFile(to, value(await env.readBinaryFile(from, context)), context)),
		writeFile: async (file, text) => value(await env.writeFile(file, text, context)),
		tempDir: async (prefix) => value(await env.createTempDir(prefix, context)),
		async tempRoot() {
			const r = await host.run(["sh", "-c", 'printf %s "$' + '{TMPDIR:-/tmp}"'], { cwd: env.cwd });
			return (r.code === 0 && r.stdout.replace(/(.)\/+$/, "$1")) || "/tmp";
		},
		remove: async (target) => value(await env.remove(target, { recursive: true, force: true }, context)),
	};
	return host;
}
