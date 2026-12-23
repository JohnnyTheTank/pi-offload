# pi-durable and Pi Roam

pi-offload runs on two engines. Both have the same tools, texts, agents, limits and worktrees.

| Your host                 | Use                  | A task is                                          |
| ------------------------- | -------------------- | -------------------------------------------------- |
| pi, or an app on pi's SDK | `pi-offload`         | an SDK session in the same process                 |
| an app on pi-durable      | `pi-offload/durable` | a durable task with a conversation of its own      |
| Pi Roam                   | [`roam/`](../roam)   | the same, shown in the session's list of subagents |

With pi-durable, a task survives a restart of the process. It goes on where it was, without anyone asking it to. With the SDK, it is marked `interrupted` and `/steer` continues it.

## In a pi-durable host

```ts
import { withAbortSignal } from "@earendil-works/chord/context";
import * as durable from "@earendil-works/pi-durable";
import { createDurableOffload } from "pi-offload/durable";

const offload = createDurableOffload({ durable, withAbortSignal }, { config: { maxConcurrent: 2 } });
const registry = durable.createRegistry();
for (const extension of [...yourExtensions, ...offload.extensions]) registry.install(extension);
// Open the harness with this registry, as you would without pi-offload.
```

The sample needs `@earendil-works/pi-durable` and `@earendil-works/chord` in your project; pi-offload installs neither. Pass your own copy of pi-durable. A second copy would build signals and documents your harness does not know.

Install the extensions in the given order. Your tools for files and commands (`createCodingTools()`) go before them. The first extension adds `grep`, `find` and `ls` for agents that name them. Leave it out if you have tools with these names.

### Options

| Option   | What it does                                                                                                                                                                                         |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config` | Settings over the defaults, or a function that returns them. A function is asked each time, so changes apply at once, except turning `scratchpad` on or off, which is read when the tools are built. |
| `agents` | The agents `delegate` can use. A function that returns them. Default: the built-in ones.                                                                                                             |
| `host`   | For hosts that create agents their own way: `prepare` sets up a subagent's conversation, `draft` shapes a message, `loadsModelsOnUse` skips the check whether a model exists.                        |

These settings work here: `subagentModel`, `models`, `defaultAgent`, `maxConcurrent`, `maxRetained`, `maxTurns`, `graceTurns`, `timeoutMinutes`, `verifyRetries`, `stallToolMinutes`, `stallIdleMinutes`, `resultMaxChars`, `scratchpad` and `delegationPrompt`. The others are about pi's sessions, files or terminal and do nothing. pi-offload does not read `offload.json` for you.

### From your code

`offload.tasks(harness, conversationId, models)` drives the tasks of a conversation: `start`, `list`, `get`, `steer`, `cancel`, `cancelAll`, `transcript`, and `write` and `read` for the scratchpad. Each call takes a context as its last argument.

`offload.BoardDoc` is the document with a conversation's tasks. Watch it for a live list. `offload.isSubagent()` says whether a conversation belongs to a task.

A host that offers tools its own way takes `offload.tools` and `offload.parts` instead of the extensions. Pi Roam's plugin does that; see [`roam/src/worker.ts`](../roam/src/worker.ts).

## After a restart

- A model call that was cut off is made again.
- A shell command that was cut off is not repeated. The subagent sees that it may have run in part, and decides.
- A check (`verify`) is run again.
- `watch` goes on waiting.
- Time while the process was down, or the computer asleep, does not count toward `timeoutMinutes` and stall reports.
- Messages to and from tasks arrive once.

## Pi Roam

[`roam/README.md`](../roam/README.md) says how to install the plugin and what it can do.

## What only the SDK engine has

- The task browser, the widget and the slash commands. Pi Roam shows tasks in its own interface.
- `setScheduler`, `schedule` and `requeue`.
- `/offload apply`, `/offload doctor` and agent files. A host can pass its own `agents`.
- Subagent spend in the session totals (`reportUsage`), which pi-durable counts by conversation.

pi-durable is young. pi-offload is tested with 1.10 and 1.11.
