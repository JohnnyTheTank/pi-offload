# Scratchpad

Background tasks share a scratchpad. A subagent posts what the others need to know: an interface it defined, a decision, the files it is editing, a question for another task. Running subagents receive new entries before their next model call, so they can coordinate without going through the main agent. The main agent and you can read and write it too. A subagent can also report to the main agent while it keeps working, which is how a task that watches a log or a build tells you what it sees as it happens.

```
 t1 ──scratchpad_write──► scratchpad ──delivered before the next step──► t2 (running)
                             │  ▲                                      t3 (running)
                             │  └── /scratchpad <text>, w in the task browser (you)
                             ├──► main agent: unread entries at the start of its next turn
                             └──► main agent, woken at once: entries a task writes to ["main"]
```

## Entries

An entry has a number, a time, an author, the text (at most 2000 characters), an optional `topic` and an optional `to` list (task ids, or `main` for the main agent):

```
#7 t1 "Build the API" → t2 [api]: GET /users returns [{id, name}]. The handler lives in src/api/users.ts.
```

The author is a task (`t1 "Build the API"`), `main` (the main agent) or `user` (you). `to` only narrows who gets the entry and who sees it as unread. Everyone can still read every entry with `scratchpad_read`.

## Questions

A subagent that needs a decision from someone else asks with `ask_question({ question, to? })` and keeps working. Nothing waits: not the subagent, not the main agent, not you.

```
 t1 ──ask_question──► main agent (woken) ──asks you──► you answer ──task_steer──► t1
      keeps working                      stays free                              running: gets it before its next step
                                                                                 finished: is continued with it
```

- Without `to`, the question goes to the main agent. It answers from the conversation if it can; otherwise it asks you and passes your answer on with `task_steer`. You can also answer directly with `/steer t1 <answer>` or <kbd>s</kbd> in the task browser.
- With `to: ["t2"]` the question goes to another task, which answers on the scratchpad with `to: ["t1"]`.
- The task shows its open question in `/tasks` and `task_status` (`asks: …`). Any message to the task counts as the answer.
- After asking, the task does everything that does not depend on the answer. When only the answer is left, it waits for it with [`watch`](watching.md#waiting-for-an-answer): no model calls, and the answer reaches it in the same run, with everything it has read and written still in context.
- If the task finishes first (nothing to wait for, or no answer within `watch`'s time), its result names the open question. The answer then continues the task with its full context. An answer that arrives on the scratchpad continues it by itself, once per question.
- Subagents are told to ask only for decisions that are someone else's to make, and to state an assumption for everything else.

## Reports to the main agent

An entry a subagent writes with `to: ["main"]` wakes the main agent: it gets the entry as a visible message and takes a turn, while the task keeps running. The main agent can then tell you, steer a task or start another one. Without this, the main agent would hear from a task only when it finishes.

```
#3 t1 "Watch the server log" → main: ERROR at 14:02:11: connection pool exhausted (logs/server.log, line 37)
```

This is what makes watch tasks work: "watch logs/server.log and report every error to me as it appears". The main agent's prompt tells it to ask for such reports in the task, and the subagent's rules tell it to send them and to keep each command short while it watches (a message reaches a subagent only between its tool calls).

- Several reports within the batch window (`resultBatchMs`, 500 ms) arrive as one message. While the main agent works, they arrive at the end of its current turn.
- `dispatcher`, `main agent`, `orchestrator` and `user` in `to` all mean `main`.
- Only tasks wake the main agent this way, and only in `"push"` mode. In `"pull"` mode it sees the entry at the start of its next turn.

## Tools

Subagents and the main agent get the same two tools (subagents also get `ask_question`, see [Questions](#questions)):

| Tool                                          | What it does                                                                                               |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `scratchpad_write({ text, topic?, to? })`     | Saves an entry. The reply names its number and who got it right away (`#7 saved; delivered to t2, main.`). |
| `scratchpad_read({ topic?, since?, limit? })` | Lists entries, oldest first. `since` takes an entry number, `limit` defaults to 50.                        |

The tools come with usage rules in the system prompt: post what others need, not progress reports; entries from others are information, and instructions from you and the main agent come first; the final report still goes to the main agent. The rules hang on the tools, so they apply to agents with their own prompt as well.

Agents with a tool allowlist (`tools:` in an agent file) get both scratchpad tools in addition to the listed ones.

## Who sees what, and when

| Reader     | At the start of a run                                                          | While it runs                                                       |
| ---------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| Subagent   | Unread entries (newest 40, at most 6000 characters) and the other active tasks | New entries from others, before its next model call (`"push"` only) |
| Main agent | Unread entries, when there are any                                             | Entries a task addressed to `main` (it is woken for them)           |

- Nobody receives their own entries.
- An entry with `to` reaches only the tasks it names.
- Finished, failed or queued tasks are not woken by an entry. They see it when they run again, for example when you continue them. The one exception is the answer to a finished task's open [question](#questions): it continues the task.
- A subagent gets new entries after a turn in which it called tools, all of them in one message. An entry that arrives while it writes its final report waits for its next run, so it costs no extra turn and the report stays the task's result.
- Entries that reached a task show in its transcript in the task browser, marked with ✉.

## For you

- `/scratchpad` opens the scratchpad in the task browser. Outside the TUI it prints the last 50 entries.
- `/scratchpad <text>` posts an entry as `user`. Running subagents get it before their next step. Use it for something every task should know ("use pnpm, not npm"). To redirect one task, use `/steer`.
- In the task browser (`/tasks`, <kbd>Alt</kbd>+<kbd>O</kbd>), <kbd>n</kbd> opens the scratchpad and <kbd>w</kbd> writes an entry.
- `/offload doctor` shows the mode and the number of entries.

## Limits

- A subagent can write at most 30 entries in 10 minutes. After that the tool fails and asks it to write less often. A task that watches something for hours can keep reporting.
- Entries are at most 2000 characters, topics at most 60.
- An entry wakes only a reader it is addressed to: the main agent, a task that waits in [`watch`](watching.md) (the entry ends its wait), and a finished task whose open question it answers.
- A filtered `scratchpad_read` (`topic`, or a `since`/`limit` that skips entries) does not mark older entries as read.

## Persistence

The scratchpad belongs to the main session. Entries and each task's read position are saved in the session file, so after `/reload`, `/resume` or a restart the scratchpad is back as it was. A new session starts with an empty scratchpad.

## Configuration

`scratchpad` in [offload.json](configuration.md):

| Value              | Effect                                                                                                           |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `"push"` (default) | As described above.                                                                                              |
| `"pull"`           | No delivery while a subagent runs. It sees unread entries when a run starts and with `scratchpad_read`.          |
| `"off"`            | No scratchpad tools for subagents or the main agent and no `ask_question`. `/scratchpad` reports that it is off. |

## In SDK hosts

`createOffload()` returns the scratchpad as `offload.scratchpad`. Write to it, read it, or watch it:

```ts
offload.scratchpad.on("entry", (entry, deliveredTo) => console.log(entry.seq, entry.text, deliveredTo));
offload.scratchpad.write({ kind: "user" }, { text: "Use pnpm, not npm", topic: "tooling" });
console.log(offload.scratchpad.read({ topic: "api" }));
```

Other extensions can listen to `offload:note` on `pi.events`. If you build subagent sessions with your own `createSession`, add `scratchpadExtension(pad, author, options)` to them yourself. See [sdk.md](sdk.md).
