/**
 * `grep`, `find` and `ls` for agents that may read but have no shell. pi-durable's own coding tools are
 * `read`, `write`, `edit` and `bash`, so without these an agent file with `tools: read, grep, find, ls`
 * could open files and find none. They start programs without a shell and change nothing.
 */
import path from "node:path";
import { Type } from "typebox";
import type { WorkHost } from "../core/host.ts";
import type { ToolArgs, ToolSpec } from "../core/tool-specs.ts";

const GREP_LIMIT = 100;
const FIND_LIMIT = 1000;
const LINE_MAX = 500;
/** Never searched: it holds what others wrote, or git's own files. */
const SKIPPED = [".git", "node_modules"];

const inDirectory = Type.Optional(Type.String({ description: "Directory or file. Default: the working directory." }));

const GREP = {
	name: "grep",
	label: "Grep",
	description: `Search file contents for an extended regular expression. Answers path:line:text, at most ${GREP_LIMIT} lines unless \`limit\` says otherwise. Skips ${SKIPPED.join(" and ")} and binary files.`,
	promptSnippet: "Search file contents",
	parameters: Type.Object({
		pattern: Type.String({ description: "Extended regular expression, or plain text with `literal`" }),
		path: inDirectory,
		glob: Type.Optional(Type.String({ description: "Only files with a matching name, e.g. *.ts" })),
		ignoreCase: Type.Optional(Type.Boolean()),
		literal: Type.Optional(Type.Boolean({ description: "Take the pattern as plain text" })),
		context: Type.Optional(Type.Integer({ minimum: 0, maximum: 20, description: "Lines around each match" })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })),
	}),
} satisfies ToolSpec;

const FIND = {
	name: "find",
	label: "Find",
	description: `Find files by name, below a directory. Answers paths relative to it, at most ${FIND_LIMIT} unless \`limit\` says otherwise. Skips ${SKIPPED.join(" and ")}.`,
	promptSnippet: "Find files by name",
	parameters: Type.Object({
		pattern: Type.String({
			description:
				"Glob for the file name, e.g. *.test.ts; with a slash it is matched against the path, e.g. src/*/index.ts",
		}),
		path: inDirectory,
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 })),
	}),
} satisfies ToolSpec;

const LS = {
	name: "ls",
	label: "List",
	description: "List a directory, hidden files included. Directories end with a slash.",
	promptSnippet: "List a directory",
	parameters: Type.Object({ path: inDirectory }),
} satisfies ToolSpec;

type Search = { host: WorkHost; cwd: string };

/** At most `limit` lines, long ones cut. */
function lines(output: string, limit: number): string {
	const all = output.split("\n").filter(Boolean);
	const shown = all.slice(0, limit).map((l) => (l.length > LINE_MAX ? `${l.slice(0, LINE_MAX)}…` : l));
	if (all.length > limit) shown.push(`[${all.length - limit} more lines; narrow the search or raise \`limit\`]`);
	return shown.join("\n");
}

async function grep(args: ToolArgs<typeof GREP>, { host, cwd }: Search): Promise<string> {
	const program = ["grep", "-rnI", ...SKIPPED.map((dir) => `--exclude-dir=${dir}`), args.literal ? "-F" : "-E"];
	if (args.ignoreCase) program.push("-i");
	if (args.context) program.push("-C", String(args.context));
	if (args.glob) program.push(`--include=${args.glob}`);
	const target = path.resolve(cwd, args.path ?? ".");
	program.push("-e", args.pattern, target);
	const r = await host.run(program, { cwd });
	// 1: no match. 2 with output: some files could not be read.
	if (r.code > 1 && !r.stdout) throw new Error(r.stderr.trim() || `grep ended with ${r.code}`);
	const output = lines(r.stdout, args.limit ?? GREP_LIMIT);
	return output.replaceAll(`${cwd}/`, "") || "No matches.";
}

async function find(args: ToolArgs<typeof FIND>, { host, cwd }: Search): Promise<string> {
	const target = path.resolve(cwd, args.path ?? ".");
	const skipped = SKIPPED.flatMap((dir, i) => [...(i ? ["-o"] : []), "-name", dir]);
	const wanted = args.pattern.includes("/")
		? ["-path", `${target}/${args.pattern.replace(/^\/+/, "").replaceAll("**/", "*")}`]
		: ["-name", args.pattern];
	const r = await host.run(["find", target, "(", ...skipped, ")", "-prune", "-o", ...wanted, "-print"], { cwd });
	if (r.code !== 0 && !r.stdout) throw new Error(r.stderr.trim() || `find ended with ${r.code}`);
	const found = r.stdout.split("\n").filter(Boolean);
	const relative = found.map((file) => path.relative(target, file) || ".").sort();
	return lines(relative.join("\n"), args.limit ?? FIND_LIMIT) || "No files found.";
}

async function ls(args: ToolArgs<typeof LS>, { host, cwd }: Search): Promise<string> {
	const r = await host.run(["ls", "-1Ap", path.resolve(cwd, args.path ?? ".")], { cwd });
	if (r.code !== 0) throw new Error(r.stderr.trim() || `ls ended with ${r.code}`);
	return lines(r.stdout, FIND_LIMIT) || "Empty directory.";
}

export const SEARCH_TOOLS: readonly { spec: ToolSpec; run: (args: never, where: Search) => Promise<string> }[] = [
	{ spec: GREP, run: grep },
	{ spec: FIND, run: find },
	{ spec: LS, run: ls },
];
