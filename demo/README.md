# Demo

Two ways to try pi-offload on [`playground/`](playground/), a small JavaScript project with deliberately broken functions and failing tests (`npm test` inside it).

## Setup

```bash
npm install
cp .env.example .env    # add GEMINI_API_KEY=… and/or ANTHROPIC_API_KEY=…; .env is git-ignored
```

Pick models as `provider/id[:thinking]`, in `.env` or in front of the command:

| Variable                    | For                                     | Default                          |
| --------------------------- | --------------------------------------- | -------------------------------- |
| `PI_OFFLOAD_MODEL`          | the main agent (`demo:sdk`, `demo:tui`) | `google/gemini-flash-latest:low` |
| `PI_OFFLOAD_SUBAGENT_MODEL` | subagents                               | same as the main agent           |

```bash
PI_OFFLOAD_MODEL=google/gemini-4-neon:high PI_OFFLOAD_SUBAGENT_MODEL=anthropic/claude-sonnet-5-5:medium npm run demo:sdk
```

Each provider needs its key in `.env` (`GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, …) or a `pi /login`.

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

## A scenario to walk through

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
