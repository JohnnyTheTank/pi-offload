# Using pi-offload in an SDK host

pi-offload is a regular pi extension, so it works in any program that runs pi sessions through the SDK. `createOffload()` returns:

- `extension`: the extension factory for `DefaultResourceLoader({ extensionFactories })`.
- `tasks`: a `TaskManager` you can use directly. It has no UI and works without an LLM in between.
- `scratchpad`: the [scratchpad](scratchpad.md) the subagents, the main agent and the user share. `write(author, { text, topic?, to? })`, `read({ topic?, since?, limit? })`, `unread(reader)`, and an `entry` event with the entry and the tasks it reached.
- `config()`: the effective settings and where each value came from (what `/offload config` shows).
- `agents()`: the agents `delegate` can use, with diagnostics (what `/offload agents` lists).
- `doctor()`: the `/offload doctor` report as text, once the session is bound.

The public API also exports `applyWorktree` (what `/offload apply` does), `listOffloadWorktrees`, `findAgent`, `formatAgentList`, `doctorReport` and `configReport`, so a host can offer the same actions in its own UI.

```ts
import { createAgentSession, DefaultResourceLoader, getAgentDir } from "@earendil-works/pi-coding-agent";
import { createOffload } from "pi-offload";

const cwd = process.cwd();
const offload = createOffload({ config: { maxConcurrent: 3 } });

const loader = new DefaultResourceLoader({ cwd, agentDir: getAgentDir(), extensionFactories: [offload.extension] });
await loader.reload();
const { session } = await createAgentSession({ cwd, resourceLoader: loader });

// Fires session_start: pi-offload loads its config files and agents and restores saved tasks.
await session.bindExtensions({});
```

`session.prompt()` resolves only when the main agent's turn ends. Don't await it on your input path, or the main agent is not responsive any more:

```ts
void session.prompt(text, session.isStreaming ? { streamingBehavior: "steer" } : undefined);
```

When you are done:

```ts
await offload.tasks.shutdown(); // aborts running subagents, disposes their sessions, removes worktrees
session.dispose();
```

A complete example with a terminal UI is [demo/sdk-host.ts](../demo/sdk-host.ts). [demo/web](../demo/web) puts the same host behind an HTTP server with server-sent events and a browser UI built with assistant-ui: the main agent's chat, cards for `delegate` calls and results, and a task panel that steers, continues and cancels tasks through `offload.tasks`.

## Options

`createOffload(options)`. All options are optional.

| Option             | Default                           | Meaning                                                                              |
| ------------------ | --------------------------------- | ------------------------------------------------------------------------------------ |
| `config`           | —                                 | Settings from [configuration.md](configuration.md). They override the config files.  |
| `configFiles`      | `true`                            | Read `offload.json` files. `false` uses only defaults and `config`.                  |
| `agentDir`         | `getAgentDir()`                   | pi's config directory: config file, agents, saved subagent sessions.                 |
| `model`            | see [Models](../README.md#models) | Subagent model: a `Model` object or `"provider/id[:thinking]"`.                      |
| `thinkingLevel`    | the main agent's                  | Subagent thinking level when the model spec has none.                                |
| `modelRuntime`     | the main session's                | Model runtime (providers and credentials) for subagents.                             |
| `subagent`         | —                                 | How subagent sessions are built; see below.                                          |
| `workspace`        | git worktrees                     | A `WorkspaceProvider` for `isolation: "worktree"`, or `false` to disable isolation.  |
| `delegationPrompt` | built in                          | Text appended to the main system prompt, or `false` for none.                        |
| `commands`         | `true`                            | Register `/tasks`, `/steer`, `/cancel`, `/offload` and the shortcut.                 |
| `resultBatchMs`    | `500`                             | Results finishing within this window are delivered as one message. Failures skip it. |
| `waitForTasks`     | print and json mode               | Hold the end of the main run until the tasks are done and hand their results over.   |
| `createSession`    | SDK sessions                      | Replace how a subagent is created, e.g. with a fake in tests (`SessionFactory`).     |

`subagent` options:

| Option               | Default     | Meaning                                                                                                                                                          |
| -------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `extensions`         | config      | `"inherit"`: discover extensions like the pi CLI (settings, packages, extension directories, plus MCP, codemode and tool search). `"none"`: only built-in tools. |
| `taskExtensions`     | —           | `(task) => InlineExtension[]`: extensions built for one task. pi-offload adds the scratchpad and `watch` this way. Loaded also with `extensions: "none"`.        |
| `extensionFactories` | —           | Inline extensions every subagent gets, e.g. the ones your host gives its main session.                                                                           |
| `mcp`                | config      | Connect MCP servers in subagents.                                                                                                                                |
| `contextFiles`       | `true`      | Load `AGENTS.md` and `CLAUDE.md`.                                                                                                                                |
| `skills`             | `true`      | Load skills.                                                                                                                                                     |
| `systemPrompt`       | built in    | Replaces pi-offload's subagent rules.                                                                                                                            |
| `appendSystemPrompt` | —           | Extra text for every subagent's system prompt.                                                                                                                   |
| `uiContext`          | the main UI | Returns the UI that dialogs of subagent extensions use. Without one, dialogs answer like pi's print mode (`confirm` is false).                                   |
| `onSessionEvent`     | —           | Receives every raw `AgentSessionEvent` of every subagent, with its task id.                                                                                      |

With `extensions: "inherit"`, subagents in an SDK host load what the pi CLI would load from the agent directory. That can be more than your host's main session has. If your host builds its main session from a fixed set of extensions, give subagents the same set with `extensionFactories` and `extensions: "none"`.

pi's MCP extension reads `mcp.json` from `getAgentDir()`, the directory in `PI_CODING_AGENT_DIR` or `~/.pi/agent`, even when you pass another `agentDir`. `/offload doctor` warns when the two differ.

## TaskManager

| Member                                      | Description                                                                                                                                                       |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start(spec)`                               | Starts a task, or queues it, and returns it. The extension's `delegate` tool uses this.                                                                           |
| `get(id)`, `list()`, `active()`             | Tasks by id (`t3` or `3`), all tasks, queued and running tasks.                                                                                                   |
| `transcript(id)`                            | What the subagent did: prompts, steers, assistant text, tool calls and results. Loaded from disk for restored tasks.                                              |
| `steer(id, message, by?)`                   | Running: inject before the next step. Queued: add to the prompt. Otherwise: continue the task.                                                                    |
| `cancel(id, by?)`, `cancelAll(by?)`         | Abort running or queued tasks.                                                                                                                                    |
| `canContinue(id)`                           | Whether `steer` can continue a finished task (its session is loaded or saved).                                                                                    |
| `continueRefusal(id)`                       | Why `steer` would not continue the task (`"it is still running"`, `"its session was released and not saved"`), or `undefined`.                                    |
| `markRead(id)`                              | Notes that the main agent has the result of the task's last run. The extension calls it when it delivers a result or `task_status` shows one.                     |
| `idle()`                                    | Resolves when nothing is queued or running.                                                                                                                       |
| `saved(id)`                                 | Resolves when a task that just ended has saved its state. Its status says `done` before its worktree changes are committed: wait for this before a diff or apply. |
| `configure({ maxConcurrent, maxRetained })` | Change limits at runtime.                                                                                                                                         |
| `shutdown()`                                | Lets tasks that just ended save their state (worktree commit, `finished`), then aborts the rest, disposes all sessions, releases worktrees and forgets all tasks. |

`by` is `"user"` (default) or `"agent"`. A `"user"` steer leaves a note for the main agent, and a task cancelled by `"user"` is reported without starting a main-agent turn.

Events (`tasks.on(name, listener)`):

| Event        | Arguments           | When                                                       |
| ------------ | ------------------- | ---------------------------------------------------------- |
| `created`    | `task`              | A task was added.                                          |
| `started`    | `task`              | A run started (the first one or a continuation).           |
| `update`     | `task`              | Anything changed: status, activity, usage.                 |
| `transcript` | `task, entry`       | A transcript entry was added.                              |
| `steered`    | `task, message, by` | A message was sent to the task.                            |
| `usage`      | `task, report`      | One subagent model call finished (provider, model, usage). |
| `finished`   | `task`              | A run ended: `done`, `failed` or `cancelled`.              |
| `read`       | `task`              | The main agent got the result (`markRead`).                |
| `stalled`    | `task, reason`      | A running task seems stuck (long tool call, no progress).  |

Other extensions get the same events through `pi.events` (names in `OFFLOAD_EVENTS`):

| `pi.events` name                                                            | Payload                                                                         |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `offload:created`, `offload:started`, `offload:updated`, `offload:finished` | a plain-object snapshot of the task                                             |
| `offload:steered`                                                           | `{ task, message, by }`                                                         |
| `offload:stalled`                                                           | `{ task, reason }`                                                              |
| `offload:usage`                                                             | `{ task: id, provider, model, usage }`                                          |
| `offload:note`                                                              | `{ entry, deliveredTo }` (a scratchpad entry and the running tasks that got it) |

## A task

| Field                               | Description                                                                                 |
| ----------------------------------- | ------------------------------------------------------------------------------------------- |
| `id`, `title`, `prompt`, `cwd`      | As given to `delegate`. `cwd` is the worktree path for isolated tasks.                      |
| `agent`, `modelLabel`               | The agent and `provider/id:thinking` used.                                                  |
| `status`                            | `queued`, `running`, `done`, `failed`, `cancelled` or `interrupted` (stopped by a restart). |
| `activity`                          | What it is doing now, e.g. `bash npm test`.                                                 |
| `turns`, `toolCalls`, `usage`       | Counters; `usage` is `{ input, output, cost }`.                                             |
| `resultText`, `resultFile`, `error` | The last run's outcome.                                                                     |
| `runs`, `steers`                    | Number of runs, and messages sent to the task.                                              |
| `worktree`                          | Branch, path, base commit, commits and diffstat for isolated tasks.                         |
| `sessionFile`                       | The saved subagent session, if `persistSessions` is on.                                     |

## Tests without an LLM

pi-ai's faux provider can play both the main agent and the subagents. pi-offload's own integration tests do this, see [test/integration.test.ts](../test/integration.test.ts). For unit tests of your host, pass `createSession` and return a fake `SubagentHandle` (`prompt`, `steer`, `abort`, `dispose`) that emits `turn`, `tool_start`, `tool_end` and `settled` events.
