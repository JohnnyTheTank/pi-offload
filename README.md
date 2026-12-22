# pi-offload

**Background subagents for [pi](https://github.com/earendil-works/pi).** The main agent hands work to subagents that run in the background, so it stays free to talk to you. You can watch, redirect, continue or cancel each subagent while it works.

[![CI](https://github.com/JohnnyTheTank/pi-offload/actions/workflows/ci.yml/badge.svg)](https://github.com/JohnnyTheTank/pi-offload/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![pi 1.10+](https://img.shields.io/badge/pi-1.10%2B-8a63d2)
![Node 22.19+](https://img.shields.io/badge/node-22.19%2B-339933)

![The task browser: four background tasks with status, turns, tokens and cost](docs/assets/task-browser.svg)

- **Responsive main agent.** `delegate` returns at once. Results come back on their own as messages, and the main agent summarizes them.
- **Steer while it works.** Send a running subagent a new instruction, continue a finished one with its full context, or cancel it. Do this through the main agent, with slash commands, or from the task browser.
- **Subagents have your whole setup.** Each subagent is an in-process pi SDK session (`createAgentSession`) with the same extensions, MCP servers, skills, context files and credentials as the main agent. pi-offload itself is the only extension it leaves out, so subagents cannot delegate further.
- **Shared scratchpad.** Subagents post interfaces, decisions and questions for each other. Running subagents receive new entries before their next step, so parallel tasks coordinate without the main agent. You and the main agent can read and write it too.
- **Model routing.** The main agent picks a tier for every task (`fast`, `standard`, `strong`), and you say which model each tier means. Watching a terminal runs on a cheap model, hard debugging on a strong one.
- **Questions without waiting.** A subagent that needs a decision asks and keeps working. The answer reaches it while it runs, or continues it if it has finished.
- **Waiting that costs nothing.** A subagent waits for a log line, a finished build or a server with the `watch` tool: no model calls until something happens, and a message from you still reaches it at once.
- **Reports while it runs.** A subagent that watches a log, a terminal or a build tells the main agent what it finds the moment it finds it, and keeps watching. You hear about an error when it happens, not when the task ends.
- **Live task browser.** `/tasks` or <kbd>Alt</kbd>+<kbd>O</kbd> lists every task. Open one to follow its transcript as it happens.
- **Agents.** Use the built-in `scout` (read-only), `reviewer` and `worker` agents, write your own as markdown files with a model, a tool allow- or denylist, a turn limit and a prompt, or install pi packages that ship agents.
- **Git worktree isolation.** With `isolation: "worktree"`, a task works on its own branch in a separate checkout. Parallel edits do not collide.
- **Survives restarts.** Tasks are saved with the session. After a restart, `/steer` continues any of them where it stopped.
- **Budget and cost.** Turn limits with a wrap-up request, optional timeouts, and per-task tokens and cost. Subagent spend counts in pi's session totals.
- **Works in Pi Roam.** The [plugin](roam/README.md) brings background tasks to Pi Roam. There they go on by themselves after a restart.
- **Works in your own SDK host.** `createOffload()` returns the extension and a UI-free `TaskManager`, so you can drive tasks from code.

## Install

```bash
pi install git:github.com/JohnnyTheTank/pi-offload
```

To try it for one run without installing:

```bash
git clone https://github.com/JohnnyTheTank/pi-offload
cd pi-offload && npm install
pi -e ./src/index.ts
```

pi-offload needs pi 1.10 or later and Node 22.19 or later. Run `/offload doctor` to check what it sees.

## Try this first

In any project, ask for something that takes a while:

```
Find out why the build is slow and fix the worst offender.
```

The main agent calls `delegate`, says that task `t1` started, and ends its turn. Then try:

1. Ask it something unrelated. It answers right away while `t1` keeps working.
2. Press <kbd>Alt</kbd>+<kbd>O</kbd> (or type `/tasks`) and open `t1` to watch its transcript.
3. Press <kbd>s</kbd> in the browser, or type `/steer t1 only touch the webpack config`. `t1` picks this up before its next step.
4. When `t1` is done, its report arrives as a message and the main agent summarizes it.
5. `/steer t1 now also update the docs` continues the finished task with everything it already knows.

![A task's live transcript in the task browser, with a steering message](docs/assets/transcript.svg)

## How it works

```
 you ──► main agent ──delegate──► subagent t1  (own AgentSession, same extensions + MCP)
          │    ▲                  subagent t2  (git worktree on branch offload/t2-…)
          │    └── results arrive as messages; the main agent summarizes them
          └─ stays free: answers questions, starts more tasks, steers or cancels
```

1. A system-prompt addition tells the main agent to delegate anything that needs more than one or two quick tool calls. The main agent keeps all its own tools for small things.
2. `delegate` starts a subagent and returns a task id. At most `maxConcurrent` subagents run at once (default 4). Further tasks wait in a queue.
3. While a subagent works, the TUI shows it above the editor. The task browser shows the full transcript.
4. If the task has a `verify` command (`delegate({ verify: "npm test" })` or `verify:` in an agent file), pi-offload runs it when the subagent is done. A failure goes back to the subagent for one fix, and the result says whether the check passed. That is evidence the main agent can trust more than the subagent's own report.
5. When it finishes, the result goes into the main session as an `offload-result` message, which starts a turn. Results that finish together are batched into one message. A long result is truncated in context, and the full text is written to a file whose path is in the message.

## Controlling tasks

| Through the main agent       | Directly (no LLM; works while the agent is busy)                     | In the task browser                         |
| ---------------------------- | -------------------------------------------------------------------- | ------------------------------------------- |
| `task_status` list or detail | `/tasks [id]`, `/offload log <id> [n]`                               | <kbd>Enter</kbd> opens a task               |
| `task_steer` redirect        | `/steer <id> <message>`                                              | <kbd>s</kbd> steer or continue              |
|                              | `/offload apply <id>` (a worktree task's changes into your checkout) |                                             |
| `task_cancel`                | `/cancel <id\|all>`                                                  | <kbd>c</kbd> twice cancels                  |
| `scratchpad_write` for all   | `/scratchpad [text]`                                                 | <kbd>n</kbd> scratchpad, <kbd>w</kbd> write |

What a steer does depends on the task's state:

- **Running:** the message is injected before the subagent's next model call.
- **Queued:** the message is added to the task's instructions.
- **Finished, failed, cancelled or interrupted:** the subagent continues with its full previous context and reports again.

When you steer directly, the main agent gets a short note about it, so it understands the next result.

## Scratchpad

Tasks share a scratchpad for what the others need to know. A subagent that defines an API, renames a function or starts editing a file posts it with `scratchpad_write`, and every running subagent gets the entry before its next model call:

```
#3 t1 "Build the API" [api]: GET /users returns [{id, name}]. Handler in src/api/users.ts.
```

A task that starts later sees all unread entries when it begins. Finished tasks are not woken. The main agent sees new entries at the start of its next turn, and is woken at once by an entry a task addresses to it (`to: ["main"]`). Ask for that when a task should watch something: "watch logs/server.log and tell me about every error as it appears". `/scratchpad <text>` posts a note to all running tasks, and <kbd>n</kbd> in the task browser shows the scratchpad live. Details: [docs/scratchpad.md](docs/scratchpad.md).

## Subagents have the same capabilities

A subagent loads resources the way the pi CLI does:

- **Extensions:** everything from your settings, installed packages and extension directories. Extensions you passed with `pi -e` for this run are included too.
- **Built-ins:** the MCP, codemode and tool-search extensions that the CLI adds.
- **MCP servers:** from `mcp.json`. Each subagent connects its own clients.
- **Also loaded:** skills, `AGENTS.md`/`CLAUDE.md` context files, and project-trust decisions.
- **Model access:** the main session's model runtime, so providers and credentials are shared.

When a subagent's extension asks a question (a permission prompt, an MCP sign-in), the dialog shows in your TUI. It is labelled with the task, and dialogs appear one at a time.

pi's `--no-extensions`, `--no-mcp`, `--no-skills` and `--no-context-files` flags apply to subagents too. The config keys `extensions: "none"` and `mcp: false` turn these off for subagents only.

## Agents

| Agent      | Tools                    | Use                                                     |
| ---------- | ------------------------ | ------------------------------------------------------- |
| `general`  | same as the main agent   | default, any task                                       |
| `scout`    | `read grep find ls`      | read-only exploration, reports files and where to start |
| `reviewer` | `read grep find ls bash` | finds defects with evidence, may run tests, never edits |
| `worker`   | same as the main agent   | the smallest correct change for a clearly scoped task   |

Add your own in `~/.pi/agent/agents/*.md` or `~/.agents/agents/*.md`, or, in trusted projects, in `.pi/agents/*.md` or `.agents/agents/*.md`. pi packages can ship agents too:

```markdown
---

description: Writes and updates documentation
model: anthropic/claude-sonnet-5-5:low
tools: read, grep, find, ls, write, edit
max_turns: 40
---

You write documentation for developers. Match the existing style of the docs folder.
```

The main agent sees the list of agents and picks one with `delegate({ agent: "docs-writer", … })`. The prompt template `/review-loop <change>` puts `worker` and `reviewer` together: the worker makes the change, a reviewer checks it, and P0 or P1 findings go back to the same worker, for at most three rounds. The fields and precedence rules are in [docs/agents.md](docs/agents.md).

## Models

Subagents can use a different model and provider than the main agent, for example a fast main agent with thorough subagents. The format is `provider/id[:thinking]`. The first source that is set wins:

1. `model` in the `delegate` call (the main agent sets this only if you ask for a specific model)
2. the agent definition's `model`
3. the model of the task's tier, if `models` names one (see below)
4. `createOffload({ model })` in an SDK host
5. the pi flag `--subagent-model`
6. the environment variable `PI_OFFLOAD_SUBAGENT_MODEL`
7. `subagentModel` in `offload.json`
8. the main agent's current model and thinking level

```bash
pi --model google/gemini-4-neon:high --subagent-model anthropic/claude-sonnet-5-5:medium
```

### Model routing

Not every task needs the same model. The main agent gives each task a tier, and you decide which model a tier means:

| Tier       | The main agent uses it for                                 |
| ---------- | ---------------------------------------------------------- |
| `fast`     | watching a log or a process, lookups, mechanical edits     |
| `standard` | normal coding and research (the default)                   |
| `strong`   | hard debugging, design decisions, reviews of risky changes |

```json
{
	"models": {
		"fast": "anthropic/claude-haiku-5-5:low",
		"standard": "anthropic/claude-sonnet-5-5:medium",
		"strong": "anthropic/claude-opus-5-5:high"
	}
}
```

To choose the models from current rankings and the providers you have, ask the main agent to run the bundled `tune-models` skill (`/skill:tune-models`). It shows its choice and writes `offload.json` only after you agree.

A tier you leave out uses the default subagent model, with thinking at most `low` for `fast` and at least `high` for `strong`. So routing works without any configuration, and naming models makes it stronger. The main agent is told to keep work that needs judgement off the `fast` tier and to start a task again one tier up when a result is weak. An agent file can set `tier:` for its tasks. `/offload doctor` shows what each tier runs on, and the reply to `delegate` names the model that was used.

For the main agent itself, pick a fast model or a low thinking level: every reaction of the main agent is one model call, and it only dispatches.

## Worktree isolation

```
delegate({ title: "CSV export", task: "…", isolation: "worktree" })
```

The task gets its own git worktree on a new branch `offload/<id>-<title>-<hash>`. When it finishes, its changes are committed on that branch, and the result message names the branch with a diffstat. Review and merge the branch as you would any other. When the task is cleaned up (pi exits, or the task's session is released), the worktree is removed, and so is the branch if it has no commits. Details and limits are in [docs/worktrees.md](docs/worktrees.md).

## Configuration

Settings live in `~/.pi/agent/offload.json` and, in trusted projects, in `.pi/offload.json`. A project file overrides the global one. Every key is optional:

```json
{
	"$schema": "https://raw.githubusercontent.com/JohnnyTheTank/pi-offload/main/schema/offload.schema.json",
	"subagentModel": "anthropic/claude-sonnet-5-5:medium",
	"maxConcurrent": 4,
	"maxTurns": 200,
	"timeoutMinutes": 30
}
```

`/offload config` shows the effective settings and where each value comes from. All keys are documented in [docs/configuration.md](docs/configuration.md).

## In your own SDK host

```ts
import { createAgentSession, DefaultResourceLoader, getAgentDir } from "@earendil-works/pi-coding-agent";
import { createOffload } from "pi-offload";

const offload = createOffload();
const loader = new DefaultResourceLoader({ cwd, agentDir: getAgentDir(), extensionFactories: [offload.extension] });
await loader.reload();
const { session } = await createAgentSession({ cwd, resourceLoader: loader });
await session.bindExtensions({});

void session.prompt("Fix the failing tests"); // resolves when the turn ends; keep your UI free

offload.tasks.on("update", (task) => console.log(task.id, task.status, task.activity));
await offload.tasks.steer("t1", "use pnpm instead of npm");
console.log(offload.tasks.transcript("t1"));
```

For a host on pi-durable, use `pi-offload/durable`; see [docs/durable.md](docs/durable.md).

See [docs/sdk.md](docs/sdk.md) for the options, events and shutdown. A complete terminal host is in [demo/sdk-host.ts](demo/sdk-host.ts), and a web UI built with [assistant-ui](https://www.assistant-ui.com) is in [demo/web](demo/web) (`npm run demo:web:mock` runs it without an API key).

## Limitations

- **Shared directory.** Subagents without worktree isolation share the working tree. Two tasks editing the same files at the same time will interfere. The main agent is told to avoid that, or to use worktrees. The scratchpad helps tasks say which files they edit, but it does not lock anything.
- **Not a sandbox.** Subagents can do everything your main agent can, including running commands. Worktrees separate git changes, not processes.
- **Model runtime access.** To share credentials, pi-offload reads the model runtime from `ctx.modelRegistry`. This field is private in pi's types. If a pi release removes it, subagents fall back to the default runtime from your agent directory, and `/offload doctor` reports it. The integration tests fail if this path breaks.
- **Memory.** Each subagent holds a full pi session in memory, MCP connections included. Finished sessions are released after `maxRetained` tasks and reopened from disk when you continue them.
- **A running command blocks its subagent.** A message (a steer, a scratchpad entry) reaches a subagent between its tool calls. One that runs `tail -f`, `sleep` or a long build hears nothing until the command ends; cancelling still works. For waiting, subagents have the [`watch` tool](docs/watching.md), which a message does end. `timeoutMinutes` stops a run that hangs.

## Documentation

- [Configuration](docs/configuration.md): every setting, files, precedence
- [Agents](docs/agents.md): built-in agents, writing your own
- [Worktrees](docs/worktrees.md): isolation, branches, cleanup
- [Scratchpad](docs/scratchpad.md): how tasks share notes, delivery, limits
- [Watching](docs/watching.md): waiting for a log line or a command without model calls
- [SDK hosts](docs/sdk.md): `createOffload`, the `TaskManager` API, events
- [pi-durable and Pi Roam](docs/durable.md): the durable engine and the plugin
- [Architecture](docs/architecture.md): how the pieces fit together
- [Troubleshooting](docs/troubleshooting.md)
- [Backlog](docs/backlog.md): ideas from other subagent extensions, not planned yet
- [Demo](demo/README.md): a playground project, a scripted walkthrough, a terminal host and a web UI
- [Changelog](CHANGELOG.md)

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for the setup and checks. `npm run check` runs lint, typecheck and the full test suite. The tests need no API keys.

## License

[MIT](LICENSE)
