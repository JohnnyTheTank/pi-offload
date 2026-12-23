# Demo

Three ways to try pi-offload on [`playground/`](playground/), a small JavaScript project with deliberately broken functions and failing tests (`npm test` inside it).

## Setup

```bash
npm install
cp .env.example .env    # add GEMINI_API_KEY=… and/or ANTHROPIC_API_KEY=…; .env is git-ignored
```

Pick models as `provider/id[:thinking]`, in `.env` or in front of the command:

| Variable                    | For            | Default                                                        |
| --------------------------- | -------------- | -------------------------------------------------------------- |
| `PI_OFFLOAD_MODEL`          | the main agent | `google/gemini-flash-latest:low`, in `demo:tui` without `:low` |
| `PI_OFFLOAD_SUBAGENT_MODEL` | subagents      | same as the main agent                                         |

```bash
PI_OFFLOAD_MODEL=google/gemini-4-neon:high PI_OFFLOAD_SUBAGENT_MODEL=anthropic/claude-sonnet-5-5:medium npm run demo:sdk
```

Each provider needs its key in `.env` (`GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, …) or a login with `pi auth login <provider>`.

## 1. Your own SDK host: `npm run demo:sdk`

[`sdk-host.ts`](sdk-host.ts) is a small terminal program around a pi `AgentSession`, without pi's TUI. It shows how to load the extension through `extensionFactories` and how to drive `offload.tasks` directly.

| Input                | Effect                                                                     |
| -------------------- | -------------------------------------------------------------------------- |
| any text             | goes to the main agent; while it is busy, the text steers its current turn |
| `/tasks [id]`        | list tasks, or show one with its result                                    |
| `/steer <id> <text>` | redirect a running task, or continue a finished one                        |
| `/cancel <id\|all>`  | cancel                                                                     |
| `/log <id> [n]`      | the last entries of a task's transcript                                    |
| `/stop`              | abort the main agent's current turn                                        |
| `/quit`              | exit                                                                       |

## 2. pi's TUI: `npm run demo:tui`

Starts pi in the playground with `-e ../../src/index.ts`. Set the main model with `PI_OFFLOAD_MODEL` in your shell: the value in `.env` is not used here, because the shell expands the variable before `.env` is loaded. The subagent model comes from `PI_OFFLOAD_SUBAGENT_MODEL` in `.env`, or from pi's flag:

```bash
PI_OFFLOAD_MODEL=google/gemini-4-neon:high npm run demo:tui
npm run demo:tui -- --subagent-model anthropic/claude-sonnet-5-5:medium
```

Active tasks show above the editor. <kbd>Alt</kbd>+<kbd>O</kbd> or `/tasks` opens the task browser. `/tasks`, `/steer` and `/cancel` work while the agent is busy.

## 3. A web UI: `npm run demo:web`

[`web/`](web/) is a browser app built with [assistant-ui](https://www.assistant-ui.com). One Node process runs the pi session with pi-offload (like `sdk-host.ts`) and serves the app through Vite on <http://localhost:5173>.

```bash
npm install --prefix demo/web   # once; pi and pi-offload come from the repository root
npm run demo:web:mock           # scripted models: no API key, no cost
npm run demo:web                # real models, chosen as above
```

- **Chat** with the main agent. `delegate` calls show as cards with the task's live status, and results arrive as their own cards, followed by the main agent's summary. A message sent while the main agent works steers its current turn.
- **Reports and questions** that running tasks send the main agent (scratchpad entries with `to: ["main"]`) show as their own cards, amber for a report and violet for a question, with a link to the task. The main agent's reaction follows below.
- **Task panel** on the right: every task with its status, activity, turns, tokens and cost. A task that waits in [`watch`](../docs/watching.md) shows what it waits for and that it makes no model calls meanwhile. Open one for its live transcript. Steer a running task, continue a finished one, or cancel it. These go straight to `offload.tasks`, not through the main agent. Notes that reached a task show in its transcript as scratchpad cards.
- **Scratchpad** tab in the same panel: every entry the tasks, the main agent and you post to the [scratchpad](../docs/scratchpad.md), live, with a counter for new ones. Post a note to all tasks from there: running tasks read it before their next step, and the reply says which tasks got it. It goes straight to `offload.scratchpad`.
- **Mock mode** (`PI_OFFLOAD_DEMO_FAUX=1`) uses pi-ai's faux provider. The main agent delegates two tasks when asked to fix the tests, calls `task_status` when asked for the status, and answers anything else directly. The subagents read three playground files with a pause before each step (4 s, or `PI_OFFLOAD_DEMO_STEP_MS`), acknowledge steers and change nothing. Mock mode keeps its pi files in a temporary directory and loads no extensions, skills or MCP servers from your setup.

The server listens on 127.0.0.1 only and accepts requests only for its own host name and origin, because the agent can run commands. `PORT` changes the port. The state lives in the server process: reloading the page keeps the conversation and the tasks, restarting the server starts over.

| File                                                     | What it does                                                                  |
| -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| [`server/host.ts`](web/server/host.ts)                   | the pi session, `createOffload()`, models, and the events sent to browsers    |
| [`server/messages.ts`](web/server/messages.ts)           | pi session events → chat messages; results become `offload_result` tool calls |
| [`server/main.ts`](web/server/main.ts)                   | HTTP API, server-sent events, Vite middleware                                 |
| [`server/faux.ts`](web/server/faux.ts)                   | the scripted models of mock mode                                              |
| [`src/runtime.tsx`](web/src/runtime.tsx)                 | assistant-ui's `useExternalStoreRuntime` over the server's state              |
| [`src/components/offload/`](web/src/components/offload/) | the `delegate` and result cards, the task panel and the scratchpad            |

The chat itself is assistant-ui's `Thread` from its shadcn registry (`src/components/assistant-ui/`, `src/components/ui/`). The only changes to it: Send replaces Stop while you type during a run, and buttons for features the runtime does not offer (attachments, regenerate) are hidden.

## The README's recording

[`video/`](video/) records the animation in the README: pi's real TUI in a pseudo-terminal, on a copy of the playground. The models are scripted ([`video/model.ts`](video/model.ts)). The subagent sessions, their tool calls, the edit and the test runs are real.

```bash
npm install --prefix demo/video   # once
npm run demo:video                # writes docs/assets/demo.webp and demo.mp4
```

It needs `rsvg-convert`, `ffmpeg` and `img2webp` (`brew install librsvg ffmpeg webp`), and takes about a minute. Record it again when the TUI changes.

## A scenario to walk through

In the web demo, the task panel does what `/tasks`, `/steer` and `/cancel` do here.

1. `Fix the failing tests in this project. Do not change the tests.`
   The main agent calls `delegate`, reports that `t1` started, and is free again.
2. Right after: `What does topWords do?`
   The main agent answers while `t1` keeps working.
3. `/tasks`, then open `t1` (or `/tasks t1` in the SDK host).
   You see its status, current tool, tokens and transcript.
4. `/steer t1 Also add JSDoc comments to every function.`
   `t1` takes the instruction at its next step.
5. A second task: `Add a CLI bin/textstats.js that prints all stats for a file, with a test. Use a worktree.`
   `t2` runs in parallel on its own branch.
6. `/cancel t2`, or tell the main agent "stop the CLI task".
7. When `t1` is done, its result arrives on its own and the main agent summarizes it.
8. `/steer t1 Now add a test for empty input.`
   `t1` continues with its previous context.
9. `/offload doctor` shows what the subagents inherit.

`npm run demo:reset` restores the playground afterwards. Branches from worktree tasks stay in this repository; delete them with `git branch -D offload/…`.
