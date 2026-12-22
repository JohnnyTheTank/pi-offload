// The main agent delegates in a session of a test Pi, and the tasks run, report, go on and stop there.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { until, withTicks } from "@earendil-works/pi-roam/v1";
import { type ConversationKey, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { owner, type TestHarness, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { HeldThings, type KnownSettings, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { changed, type OffloadId, OffloadKind, type Settings, type SettingsChange } from "../src/contract.ts";
import { type Asked, context, open, play, say, use, waitFor } from "./helpers.ts";

/** A main agent that delegates when asked to and confirms everything else. */
const delegating =
	(...tasks: readonly object[]) =>
	({ last }: Asked) =>
		last.includes("go") && !last.includes("Task t")
			? use(...tasks.map((task) => ["delegate", task] as [string, object]))
			: say("ok");

it("runs a task in the background and reports its result", async (t) => {
	const { h, folder } = await open(t);
	const asked = play(h, {
		main: delegating({ title: "Look", task: "Where are we?" }),
		task: ({ last }) =>
			last.includes("Where are we?") ? use(["bash", { command: "pwd" }]) : say(`It is ${last.trim()}`),
	});
	assert.equal((await h.ask("go", context)).status, "done");
	await waitFor(() => asked.some((a) => a.who === "main" && a.last.includes("It is")), "the result");

	const main = asked[0]!;
	assert.equal(main.who, "main");
	for (const name of [
		"delegate",
		"task_status",
		"task_steer",
		"task_cancel",
		"scratchpad_write",
		"scratchpad_read",
		"bash",
	])
		assert.ok(main.tools.includes(name), `${name} for the main agent`);
	for (const name of ["watch", "ask_question", "grep", "find", "ls"])
		assert.ok(!main.tools.includes(name), `no ${name} for the main agent`);
	assert.match(main.prompt, /<offload-delegation>/);

	const task = asked.find((a) => a.who === "task")!;
	for (const name of ["bash", "read", "watch", "ask_question", "scratchpad_write"])
		assert.ok(task.tools.includes(name), `${name} for the task`);
	for (const name of ["delegate", "task_status", "grep"])
		assert.ok(!task.tools.includes(name), `no ${name} for the task`);
	assert.doesNotMatch(task.prompt, /<offload-delegation>/);

	const result = asked.find((a) => a.who === "main" && a.last.includes("It is"))!;
	assert.match(result.last, /t1/);
	assert.ok(result.last.includes(folder), result.last);
	assert.deepEqual([...h.errors], []);
});

const settings = async (h: TestHarness) =>
	(await until(
		await h.host.registry(SessionSettings, context),
		(now) => now?.known === true,
		context,
	)) as KnownSettings;
const named = async (h: TestHarness) =>
	[...(await settings(h)).conversations].flatMap(([key, own]) => (own.name === undefined ? [] : [{ key, ...own }]));

it("registers the subagent with the session, in its own worktree", async (t) => {
	const { h, folder } = await open(t, { git: true });
	const asked = play(h, {
		main: delegating({ title: "Change it", task: "Edit a.txt", isolation: "worktree" }),
		task: ({ last }) =>
			last.includes("Edit a.txt")
				? use(["bash", { command: "echo two >> a.txt; pwd" }])
				: say(`Changed in ${last.trim()}`),
	});
	await h.ask("go", context);
	await waitFor(() => asked.some((a) => a.who === "main" && a.last.includes("Changed in")), "the result");
	const [subagent] = await named(h);
	assert.equal(subagent?.name, "t1 Change it");
	assert.notEqual(subagent.location?.folder, folder);
	const changed = asked.findLast((a) => a.who === "task")!;
	assert.ok(changed.last.includes(subagent.location!.folder), changed.last);
	assert.equal(readFileSync(path.join(folder, "a.txt"), "utf8"), "one\n");
	assert.equal(readFileSync(path.join(subagent.location!.folder, "a.txt"), "utf8"), "one\ntwo\n");
	// Who the messages are from, as the page shows them.
	const { durable } = await h.harness(context);
	const root = await durable.root(context);
	const entries = await root.commit(
		async (tx) => (await tx.scanEntries({ conversationId: root.id }, 100)).items,
		context,
	);
	const report = entries.map((entry) => inputAuthor(entry)).find((author) => author?.kind === "subagent");
	assert.deepEqual(report, { kind: "subagent", conversation: subagent.key, name: "Change it", outcome: "answered" });
});

it("gives a read-only agent its tools and nothing else", async (t) => {
	const { h } = await open(t, { git: true });
	const asked = play(h, {
		main: delegating({ title: "Find it", task: "Find one", agent: "scout" }),
		task: ({ last }) => (last.includes("Find one") ? use(["grep", { pattern: "one" }]) : say(`Found ${last.trim()}`)),
	});
	await h.ask("go", context);
	await waitFor(() => asked.some((a) => a.who === "main" && a.last.includes("Found a.txt:1:one")), "the result");
	const { tools } = asked.find((a) => a.who === "task")!;
	for (const name of ["read", "grep", "find", "ls", "watch", "ask_question", "scratchpad_write", "scratchpad_read"])
		assert.ok(tools.includes(name), name);
	for (const name of ["bash", "edit", "write", "delegate", "codemode"]) assert.ok(!tools.includes(name), `no ${name}`);
});

it("continues a finished task, also one that was put away", async (t) => {
	const { h } = await open(t);
	const asked = play(h, {
		main: ({ last }) => {
			if (last.includes("go")) return use(["delegate", { title: "Count", task: "Say one" }]);
			if (last.includes("more")) return use(["task_steer", { id: "t1", message: "Say two" }]);
			return say("ok");
		},
		task: ({ text, last }) => say(last.includes("Say two") ? `two after ${text.includes("Say one")}` : "one"),
	});
	const reported = (word: string) => () => asked.some((a) => a.who === "main" && a.last.includes(word));
	await h.ask("go", context);
	await waitFor(reported("one"), "the first result");
	const [{ key }] = (await named(h)) as [{ key: ConversationKey }];
	const objects = (await h.harness(context)).objects!;
	await h.host.root(
		(ctx) => withTicks(objects.agent, "archive")!.archiveAgent({ conversation: key, archived: true }, ctx),
		context,
	);
	await h.ask("more", context);
	await waitFor(reported("two after true"), "the second result");
	const all = await named(h);
	assert.equal(all.length, 1);
	assert.notEqual(all[0]!.archived, true);
});

it("steers and cancels a running task", async (t) => {
	const { h } = await open(t);
	const asked = play(h, {
		main: ({ last }) => {
			if (last.includes("go"))
				return use(["delegate", { title: "A", task: "Wait" }], ["delegate", { title: "B", task: "Hang" }]);
			if (last.includes("tell")) return use(["task_steer", { id: "t1", message: "Finish now" }]);
			if (last.includes("stop")) return use(["task_cancel", { id: "t2" }]);
			return say("ok");
		},
		task: ({ text, last }) => {
			if (last.includes("Finish now")) return say("finished early");
			return use(["bash", { command: text.includes("Hang") ? "sleep 30" : "sleep 0.3" }]);
		},
	});
	await h.ask("go", context);
	await waitFor(() => asked.filter((a) => a.who === "task").length >= 2, "both tasks");
	await h.ask("tell", context);
	await waitFor(() => asked.some((a) => a.who === "main" && a.last.includes("finished early")), "the steered result");
	await h.ask("stop", context);
	assert.match(h.results().find((r) => r.tool === "task_cancel")?.text ?? "", /t2 is cancelled/);
});

it("goes on after a restart of the worker", async (t) => {
	const { h } = await open(t);
	const asked = play(h, {
		main: delegating({ title: "Long", task: "Work", verify: "test -f done.txt" }),
		task: ({ last }) => {
			if (last.includes("Work")) return use(["bash", { command: "sleep 20" }]);
			// The command was cut off by the restart.
			return last.includes("created") ? say("all done") : use(["bash", { command: "touch done.txt; echo created" }]);
		},
	});
	await h.ask("go", context);
	await waitFor(() => asked.some((a) => a.who === "task"), "the task");
	await new Promise((resolve) => setTimeout(resolve, 300));
	const before = asked.length;
	await h.restart(context);
	const result = () => asked.find((a) => a.who === "main" && a.last.includes("all done"));
	await waitFor(() => result() !== undefined, "the result after the restart");
	assert.match(result()!.last, /done\.txt.*(passed|ok)/is);
	assert.ok(asked.slice(before).some((a) => a.who === "task" && a.last.includes("created")));
	assert.equal((await named(h)).length, 1);
});

it("goes on with a check that a restart cut off", async (t) => {
	const { h } = await open(t);
	const asked = play(h, {
		main: delegating({ title: "Checked", task: "Work", verify: "echo run >> checks.txt; sleep 1" }),
		task: () => say("all done"),
	});
	await h.ask("go", context);
	const status = async () => (await h.harness(context)) && asked.filter((a) => a.who === "task").length;
	await waitFor(async () => (await status()) === 1, "the task");
	await new Promise((resolve) => setTimeout(resolve, 500));
	await h.restart(context);
	await waitFor(() => asked.some((a) => a.who === "main" && a.last.includes("all done")), "the result");
	assert.equal(asked.filter((a) => a.who === "task").length, 1);
});

it("lets a task ask, and brings it the answer", async (t) => {
	const { h } = await open(t);
	const asked = play(h, {
		main: ({ last }) => {
			if (last.includes("go")) return use(["delegate", { title: "Paint", task: "Paint it" }]);
			if (last.includes("Which colour")) return use(["task_steer", { id: "t1", message: "Blue" }]);
			return say("ok");
		},
		task: ({ last }) => {
			if (last.includes("Paint it")) return use(["ask_question", { question: "Which colour?" }]);
			if (last.includes("Blue")) return say("painted it blue");
			return use(["watch", { timeout: 20 }]);
		},
	});
	await h.ask("go", context);
	await waitFor(() => asked.some((a) => a.who === "main" && a.last.includes("painted it blue")), "the result");
});

/** Changes the settings as the machine's owner, and waits until the session's worker has them. */
async function changer(server: TestServer, h: TestHarness) {
	const holding = await until(
		await h.host.registry(HeldThings, context),
		(now) => !!now?.things.get(OffloadKind.name)?.length,
		context,
	);
	const { thing, workspace } = holding!.things.get(OffloadKind.name)!.at(-1)!;
	const principal = await owner(server, context);
	return async (change: SettingsChange) => {
		await server.host.root(
			async (ctx) => {
				const offload = await ctx.get(OffloadKind.contract, { workspace, thing: thing as OffloadId });
				await offload.set!(change, ctx);
			},
			context,
			{ principal },
		);
		await h.held(
			thing,
			({ ref }) => {
				const now = (withTicks(ref as never, "use" as never) as { settings: { value: Settings } } | undefined)
					?.settings.value;
				return now !== undefined && JSON.stringify(changed(now, change)) === JSON.stringify(now);
			},
			context,
		);
	};
}

it("follows its settings: tiers, the limit, the switch", async (t) => {
	const { server, h } = await open(t);
	const asked = play(h, {
		main: ({ last }) => {
			if (last.includes("go"))
				return use(
					["delegate", { title: "A", task: "First", tier: "fast" }],
					["delegate", { title: "B", task: "Second", tier: "strong" }],
				);
			return say("ok");
		},
		task: ({ text }) => say(text.includes("First") ? "first" : "second"),
	});
	const change = await changer(server, h);
	const main = (await settings(h)).model!;
	const other = "faux-thinking";
	await change({
		maxConcurrent: 1,
		models: { fast: { ...main, model: other as typeof main.model, thinking: "low" } },
	});
	await h.ask("go", context);
	await waitFor(() => asked.some((a) => a.who === "main" && a.last.includes("second")), "both results");
	assert.equal(asked.find((a) => a.who === "task" && a.text.includes("First"))!.model, other);
	assert.equal(asked.find((a) => a.who === "task" && a.text.includes("Second"))!.model, main.model);
	assert.match(asked[0]!.prompt, new RegExp(`fast: .*${other}:low`));
	assert.ok(asked.some((a) => a.who === "main" && a.last.includes("queued (1 already running)")));

	await change({ enabled: false });
	await h.ask("hello", context);
	const last = asked.at(-1)!;
	assert.ok(!last.tools.includes("delegate"));
	assert.doesNotMatch(last.prompt, /<offload-delegation>/);
});

it("reports a model that is not there, and runs nothing", async (t) => {
	const { server, h } = await open(t);
	const asked = play(h, {
		main: ({ last }) =>
			last.includes("go") ? use(["delegate", { title: "A", task: "First", tier: "fast" }]) : say("ok"),
		task: () => say("never"),
	});
	const change = await changer(server, h);
	const main = (await settings(h)).model!;
	await change({ models: { fast: { ...main, model: "gone" as typeof main.model, thinking: "low" } } });
	await h.ask("go", context);
	await waitFor(() => asked.some((a) => a.who === "main" && a.last.includes("failed")), "the failure");
	assert.match(asked.at(-1)!.last, /gone/);
	assert.ok(asked.every((a) => a.who === "main"));
});
