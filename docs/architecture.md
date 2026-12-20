# Architecture

pi-offload is a pi extension whose core has no UI. The core runs subagents and tracks tasks. The extension layer connects it to pi's tools, commands, messages and session file. The TUI layer draws it.

```
src/
  index.ts             public API; the default export is the extension
  offload.ts           createOffload(): wires core, extension and TUI together
  core/                no UI, no ExtensionAPI
    task-manager.ts    queue, concurrency, steering, continuation, limits, events, transcripts
    child-session.ts   builds a subagent: DefaultResourceLoader + createAgentSession + bindExtensions
    agents.ts          built-in agents, markdown agent files
    config.ts          offload.json loading, validation (typebox), layering
    worktree.ts        git worktree provider
    scratchpad.ts      shared notes: entries, read positions, subscribers
    store.ts           saved sessions, result files, transcripts from session files
    model-spec.ts      "provider/id[:thinking]"
    compat.ts          the one private pi field we read, CLI flags, -e extension paths
    format.ts          text for tools, commands, messages
    prompts.ts         delegation and subagent prompts
    watch.ts           follow a file, repeat a command, until a line matches
  extension/           uses ExtensionAPI
    tools.ts           delegate, task_status, task_steer, task_cancel
    scratchpad.ts      scratchpad_write/_read, digest at run start, delivery while running
    watch.ts           watch: wait for a file or command without model calls
    commands.ts        /tasks, /steer, /cancel, /scratchpad, /offload
    doctor.ts          /offload doctor and /offload config reports
    ui-proxy.ts        forwards dialogs of subagent extensions to the user
  tui/
    browser.ts         task browser overlay (list, live transcript, scratchpad)
    widget.ts          active tasks above the editor, footer status
    renderers.ts       tool call/result and result-message rendering
```

## A task's life

1. **delegate.** The tool calls `buildSpec()` in `offload.ts`, which resolves the agent, model, thinking level, limits, isolation, project trust, the `-e` extension paths and the session directory. Then it calls `TaskManager.start()`, which returns at once.
2. **launch.** When a slot is free, the manager acquires a worktree if needed, then calls the session factory. `child-session.ts` builds a `DefaultResourceLoader` that discovers extensions like the CLI does and adds the CLI's built-in MCP, codemode and tool-search extensions. Its `extensionsOverride` hook removes pi-offload itself. The factory then creates the session with `createAgentSession` (sharing the main session's `ModelRuntime`) and calls `bindExtensions` so `session_start` fires and MCP servers connect.
3. **run.** The manager sends the prompt. Session events are reduced to a few: `tool_start`, `tool_end`, `turn` (with usage), `retry`, `error`, `settled`. These update the task, its transcript and usage, and enforce the turn limit. The wrap-up request is sent only after a turn with tool calls: the next model call is certain then, and the request arrives with it. Sent after a final answer, a message would start another turn and replace the report. Cache reads are counted apart from input tokens, because every call reads the whole cached prefix again. The time limit's clock stops while the task waits in `watch`; at the limit the subagent is asked to wrap up, and a run that keeps working is stopped as `interrupted`, so it can be continued. Every 15 seconds the manager checks running tasks for a tool call that has been open long and for a stretch without progress (no successful tool call that was not a repeat of one before); each case is reported once with the `stalled` event, which `offload.ts` hands to the main agent. Tool calls that failed and never succeeded later with the same arguments, the context window's fill and the number of compactions go into the task and its result message.
4. **steer.** A running task gets `session.steer()`, which pi delivers before the next model call. Subagent sessions run with steering mode `"all"`, so everything queued (a steer, scratchpad entries, the wrap-up request) arrives together. A finished task is queued for a continuation run on the same session, reopened from its file if it was released. A steer that arrives while a run is closing waits for it and then continues the task. A cancel that arrives while a run is starting waits until pi has started it, because pi ignores an abort before that.
5. **finish.** `settled` ends the run. If the task has a `verify` command and the run ended normally, the manager runs it first, in the task's directory (the worktree for isolated tasks), with the clock and stall checks paused. A failure continues the task with the command's exit code and the end of its output, up to `verifyRetries` times; then the task is done with the last outcome in `task.verify`. For worktree tasks, the provider commits and inspects the branch. Then `finished` fires.
6. **report.** `offload.ts` writes the task record into the main session (`appendEntry("offload-task")`). If the result is long, it writes the full text to a file. It batches results that finish together into one `offload-result` message, sent with `deliverAs: "steer"` and `triggerTurn: true`. While the main agent works, everything that became ready is handed over as one message at the end of its turn (`turn_end`, right before pi asks for queued messages). A failed task skips the batch window. A result the main agent already read with `task_status` is not sent (`TaskManager.markRead`). A message that was queued for the main agent but not in its context when the user pressed Esc (pi's TUI clears the queue then) is sent again with its next run, or earlier when something new arrives. In print and json mode, an `agent_before_settle` handler holds the end of the main run until the tasks are done and adds their results, so the main agent answers them before pi exits.
7. **release.** Beyond `maxRetained` finished tasks, sessions are released: first those whose result the main agent has read, then the rest, each group oldest first. A task with an open question or an unread result is the likeliest to be continued soon. A released session gets a `session_shutdown` (so extensions can clean up) and is disposed. Worktrees are removed at the same time. Saved sessions stay on disk for continuations.

## Scratchpad

`createOffload()` owns one `Scratchpad` (core, no UI). Each subagent gets its own instance of the scratchpad extension through `taskExtensions`; the main session gets one too. The extension:

- registers `scratchpad_write` and `scratchpad_read`;
- answers `before_agent_start` with a hidden `offload-scratchpad` message holding the unread entries (and, for subagents, the other active tasks), then moves the reader's position;
- in `"push"` mode sends the unread entries on `turn_end` after a turn with tool calls, with `pi.sendMessage(…, { deliverAs: "steer" })`. pi asks for queued messages right after that event, so they arrive with the next model call. After a turn without tool calls (the final report) nothing is sent: the entry stays unread for the next run. Nothing wakes a finished task.

`offload.ts` subscribes as reader `main`. An entry a task addresses to `main` is handed to the main agent like a result: a visible `offload-scratchpad` message with `triggerTurn: true`, batched with `resultBatchMs`.

The main agent's rules go into the system prompt as the section `background-subagents` (`event.systemPromptOptions.sections`), with the same text on every run, so the provider's prompt cache stays valid. The list of running tasks is not part of the prompt.

`offload.ts` saves every entry as an `offload-scratchpad-entry` custom entry in the main session and each task's read position in its task record.

## Persistence

- **Task records** are custom entries in the main session file, appended on creation, start, steer and finish. The last record per task wins.
- **Scratchpad entries** are custom entries too, one per entry. On `session_start` they are restored with each task's read position (`notesSeen` in its record) and the main agent's (from the last digest it received).
- **Subagent sessions** are ordinary pi session files under `~/.pi/agent/offload/sessions/<main session id>/`.
- On `session_start`, records are read back. Tasks that were queued or running are marked `interrupted`, and the main agent gets one note listing them. The transcript of a restored task is rebuilt from its session file the first time someone opens it.

Two forks of the same main session share the files of tasks they both know. Continuing such a task in both forks appends to the same subagent session.

## Session boundaries

`/reload`, `/new`, `/resume`, `/fork` and quitting end the main session, and pi-offload stops all of its subagents at that point. A subagent cannot outlive the session that owns its records, because its result would have nowhere to go. After `/reload` or `/resume`, the stopped tasks show as `interrupted` and continue on `/steer`.

## Why in-process SDK sessions

Each subagent is a full `AgentSession` in the same Node process, not a `pi` subprocess:

- Steering, aborting and continuing are direct method calls with no RPC protocol.
- Subagents share the main session's model runtime: credentials, OAuth tokens, custom providers and model registrations.
- The extension also works inside SDK hosts that never start the pi CLI.

The cost is that a subagent which blocks the event loop, for example an extension doing synchronous heavy work, slows down everything. Tools that run commands (`bash`) spawn their own processes as usual.

## Compatibility

pi-offload uses pi's public extension and SDK API, with one exception. `compat.ts` reads the `ModelRuntime` from `ctx.modelRegistry`, a field that is private in pi's types, because `ExtensionContext` does not offer the runtime. If it disappears, subagents create a runtime from the agent directory instead. They then have the same file-based credentials but not providers registered at runtime. CI tests against the pinned pi version and the latest release.
