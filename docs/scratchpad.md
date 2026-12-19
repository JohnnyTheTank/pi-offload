# Scratchpad

Background tasks share a scratchpad. A subagent posts what the others need to know: an interface it defined, a decision, the files it is editing, a question for another task. Running subagents receive new entries before their next model call, so they can coordinate without going through the main agent. The main agent and you can read and write it too.

```
 t1 ──scratchpad_write──► scratchpad ──delivered before the next step──► t2 (running)
                             │  ▲                                      t3 (running)
                             │  └── /scratchpad <text>, w in the task browser (you)
                             └──► main agent: unread entries at the start of its next turn
```

## Entries

An entry has a number, a time, an author, the text (at most 2000 characters), an optional `topic` and an optional `to` list of task ids:

```
#7 t1 "Build the API" → t2 [api]: GET /users returns [{id, name}]. The handler lives in src/api/users.ts.
```

The author is a task (`t1 "Build the API"`), `main` (the main agent) or `user` (you). `to` only narrows who gets the entry and who sees it as unread. Everyone can still read every entry with `scratchpad_read`.

## Tools

Subagents and the main agent get the same two tools:

| Tool                                          | What it does                                                                                                  |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `scratchpad_write({ text, topic?, to? })`     | Saves an entry. The reply names its number and which running tasks got it (`#7 saved; delivered to t2, t3.`). |
| `scratchpad_read({ topic?, since?, limit? })` | Lists entries, oldest first. `since` takes an entry number, `limit` defaults to 50.                           |

The tools come with usage rules in the system prompt: post what others need, not progress reports; entries from others are information, and instructions from you and the main agent come first; the final report still goes to the main agent. The rules hang on the tools, so they apply to agents with their own prompt as well.

Agents with a tool allowlist (`tools:` in an agent file) get both scratchpad tools in addition to the listed ones.

## Who sees what, and when

| Reader     | At the start of a run                                                          | While it runs                                                       |
| ---------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| Subagent   | Unread entries (newest 40, at most 6000 characters) and the other active tasks | New entries from others, before its next model call (`"push"` only) |
| Main agent | Unread entries, when there are any                                             | Nothing: it is not interrupted                                      |

- Nobody receives their own entries.
- An entry with `to` reaches only the tasks it names.
- Finished, failed or queued tasks are not woken by an entry. They see it when they run again, for example when you continue them.
- Entries that arrive within 250 ms reach a subagent as one message.
- Entries that reached a task show in its transcript in the task browser, marked with ✉.

## For you

- `/scratchpad` opens the scratchpad in the task browser. Outside the TUI it prints the last 50 entries.
- `/scratchpad <text>` posts an entry as `user`. Running subagents get it before their next step. Use it for something every task should know ("use pnpm, not npm"). To redirect one task, use `/steer`.
- In the task browser (`/tasks`, <kbd>Alt</kbd>+<kbd>O</kbd>), <kbd>n</kbd> opens the scratchpad and <kbd>w</kbd> writes an entry.
- `/offload doctor` shows the mode and the number of entries.

## Limits

- A subagent can write at most 30 entries per run. After that the tool fails and asks it to finish and put the rest in its final report.
- Entries are at most 2000 characters, topics at most 60.
- Entries never start a turn. A subagent that is waiting for an answer from another task has to check again itself (the scratchpad does not wake it).

## Persistence

The scratchpad belongs to the main session. Entries and each task's read position are saved in the session file, so after `/reload`, `/resume` or a restart the scratchpad is back as it was. A new session starts with an empty scratchpad.

## Configuration

`scratchpad` in [offload.json](configuration.md):

| Value              | Effect                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------- |
| `"push"` (default) | As described above.                                                                                     |
| `"pull"`           | No delivery while a subagent runs. It sees unread entries when a run starts and with `scratchpad_read`. |
| `"off"`            | No scratchpad tools for subagents or the main agent, and `/scratchpad` reports that it is off.          |

## In SDK hosts

`createOffload()` returns the scratchpad as `offload.scratchpad`. Write to it, read it, or watch it:

```ts
offload.scratchpad.on("entry", (entry, deliveredTo) => console.log(entry.seq, entry.text, deliveredTo));
offload.scratchpad.write({ kind: "user" }, { text: "Use pnpm, not npm", topic: "tooling" });
console.log(offload.scratchpad.read({ topic: "api" }));
```

Other extensions can listen to `offload:note` on `pi.events`. If you build subagent sessions with your own `createSession`, add `scratchpadExtension(pad, author, options)` to them yourself. See [sdk.md](sdk.md).
