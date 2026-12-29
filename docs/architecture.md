# Architecture

pi-offload has a core without pi, two engines that run subagents, and what connects them to a host. The SDK engine runs subagents as pi SDK sessions; the extension connects it to pi's tools, commands, messages and session file, and the TUI draws it. The durable engine runs them as pi-durable tasks; the plugin in `roam/` connects it to Pi Roam.

```mermaid
flowchart TB
    subgraph hosts["Where the main agent runs"]
        direction LR
        pi["pi, or an app<br/>on pi's SDK"]
        app["an app<br/>on pi-durable"]
        roam["Pi Roam"]
    end
    ext["<b>extension/</b> and <b>tui/</b><br/>tools, commands,<br/>messages, task browser"]
    plugin["<b>roam/</b><br/>plugin with settings"]
    sdk["<b>sdk/</b><br/>a subagent is<br/>a pi SDK session<br/>in the same process"]
    durable["<b>durable/</b><br/>a subagent is<br/>a conversation, its run<br/>a durable task"]
    core["<b>core/</b><br/>config, agents, limits, texts, worktrees, scratchpad, watch"]
    pi --> ext --> sdk --> core
    app --> durable
    roam --> plugin --> durable --> core
```

The same as files:

```
src/
  index.ts             public API; the default export is the extension
  offload.ts           createOffload(): wires core, SDK engine, extension and TUI together
  core/                imports no pi package; used by both engines
    types.ts           tasks, questions, notes
    config.ts          offload.json loading, validation (typebox), layering
    agents.ts          built-in agents, markdown agent files
    limits.ts          times and limits
    messages.ts        reading messages: text, tool calls, arguments
    model-spec.ts      "provider/id[:thinking]", tiers, which model a task gets
    tool-specs.ts      names, descriptions and parameters of all tools
    texts.ts           what tools answer and results say
    format.ts          durations, counts, task lists
    prompts.ts         delegation and subagent prompts
    host.ts            WorkHost: files and commands on the machine a task works on
    worktree.ts        git worktree provider
    scratchpad.ts      shared notes: entries, read positions, subscribers
    watch.ts           follow a file, repeat a command, until a line matches
  sdk/                 the pi SDK engine; no UI, no ExtensionAPI
    task-manager.ts    queue, concurrency, steering, continuation, limits, events, transcripts
    child-session.ts   builds a subagent: DefaultResourceLoader + createAgentSession + bindExtensions
    store.ts           saved sessions, result files, transcripts from session files
    agents.ts          where agent files and packages are looked for
    models.ts          models of pi's registry
    compat.ts          the one private pi field we read, CLI flags, -e extension paths
  durable/             the pi-durable engine
    index.ts           createDurableOffload(): extensions, tools, sections
    docs.ts            the documents: board (tasks, notes) and child (state of a run)
    engine.ts          queue, messages between conversations, hooks for hosts
    run.ts             a run as a durable task, limits, checks, worktrees, clocks
    tasks.ts           DurableTasks: start, list, steer, cancel, transcript, scratchpad
    tools.ts           the tools; search.ts: grep, find and ls for agents that name them
    fold.ts            reads a subagent's entries into its task
    env-host.ts        WorkHost on pi-durable's execution environment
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
roam/                  the package pi-offload-roam
  src/worker.ts        installs the durable engine in a session's worker
  src/subagents.ts     registers a task's subagent with the session; authors of messages
  src/server.ts        stores the settings; settings.tsx draws them
  src/engine/          the durable engine as one file, built by scripts/build-roam.ts
```

The next sections are about the SDK engine. [The durable engine](#the-durable-engine) follows after them.

## A task's life

From the request to the answer, when nothing goes wrong:

```mermaid
sequenceDiagram
    actor U as User
    participant M as Main agent
    participant O as offload.ts
    participant T as TaskManager
    participant S as Subagent session

    U->>M: a request
    M->>O: delegate
    O->>T: start
    T-->>O: task t1
    O-->>M: "t1 started", at once
    M->>U: t1 is on its way
    Note over U,M: they go on talking
    Note over T: waits for a free slot
    T->>S: create the session, in a worktree if asked
    T->>S: prompt
    loop until the final report
        S-->>T: tool calls, turns, usage
        Note over T: updates the task,<br/>checks limits and stalls
        opt somebody steers the task
            T->>S: message, read before the next model call
        end
    end
    S-->>T: settled, with the report
    Note over T: runs verify, commits the worktree
    T-->>O: finished
    O->>M: offload-result message, wakes it
    M->>U: what came out
```

The steps in detail:

1. **delegate.** The tool calls `buildSpec()` in `offload.ts`, which resolves the agent, model, thinking level, limits, isolation, project trust, the `-e` extension paths and the session directory. Then it calls `TaskManager.start()`, which returns at once.
2. **launch.** When a slot is free, the manager acquires a worktree if needed, then calls the session factory. `child-session.ts` builds a `DefaultResourceLoader` that discovers extensions like the CLI does and adds the CLI's built-in MCP, codemode and tool-search extensions. Its `extensionsOverride` hook removes pi-offload itself. The factory then creates the session with `createAgentSession` (sharing the main session's `ModelRuntime`) and calls `bindExtensions` so `session_start` fires and MCP servers connect.
3. **run.** The manager sends the prompt. Session events are reduced to a few: `tool_start`, `tool_end`, `turn` (with usage), `retry`, `compacted`, `error`, `settled`. These update the task, its transcript and usage, and enforce the turn limit. The wrap-up request is sent only after a turn with tool calls: the next model call is certain then, and the request arrives with it. Sent after a final answer, a message would start another turn and replace the report. Cache reads are counted apart from input tokens, because every call reads the whole cached prefix again. The time limit's clock stops while the task waits in `watch`; at the limit the subagent is asked to wrap up, and a run that keeps working is stopped as `interrupted`, so it can be continued. Every 15 seconds the manager checks running tasks for a tool call that has been open long and for a stretch without progress (no successful tool call that was not a repeat of one before); each case is reported once with the `stalled` event, which `offload.ts` hands to the main agent. Tool calls that failed and never succeeded later with the same arguments, the context window's fill and the number of compactions go into the task and its result message.
4. **steer.** A running task gets `session.steer()`, which pi delivers before the next model call. Subagent sessions run with steering mode `"all"`, so everything queued (a steer, scratchpad entries, the wrap-up request) arrives together. A finished task is queued for a continuation run on the same session, reopened from its file if it was released. A steer that arrives while a run is closing waits for it and then continues the task. A cancel that arrives while a run is starting waits until pi has started it, because pi ignores an abort before that.
5. **finish.** `settled` ends the run. If the task has a `verify` command and the run ended normally, the manager runs it first, in the task's directory (the worktree for isolated tasks), with the clock and stall checks paused. A failure continues the task with the command's exit code and the end of its output, up to `verifyRetries` times; then the task is done with the last outcome in `task.verify`. For worktree tasks, the provider commits and inspects the branch. Then `finished` fires.
6. **report.** `offload.ts` writes the task record into the main session (`appendEntry("offload-task")`). If the message would cut the result, it writes the full text to a file. It batches results that finish together into one `offload-result` message, sent with `deliverAs: "steer"` and `triggerTurn: true`. While the main agent works, everything that became ready is handed over as one message at the end of its turn (`turn_end`, right before pi asks for queued messages). A failed task skips the batch window. A result the main agent already read with `task_status` is not sent (`TaskManager.markRead`). A message that was queued for the main agent but not in its context when the user pressed Esc (pi's TUI clears the queue then) is sent again with its next run, or earlier when something new arrives. In print and json mode, an `agent_before_settle` handler holds the end of the main run until the tasks are done and adds their results, so the main agent answers them before pi exits.
7. **release.** Beyond `maxRetained` finished tasks, sessions are released: first those whose result the main agent has read, then the rest, each group oldest first. A task with an open question or an unread result is the likeliest to be continued soon. A released session gets a `session_shutdown` (so extensions can clean up) and is disposed. Worktrees are removed at the same time. Saved sessions stay on disk for continuations.

### Task states

```mermaid
stateDiagram-v2
    direction LR
    [*] --> queued: delegate
    queued --> running: a slot is free
    queued --> cancelled: cancel
    running --> done: final report
    running --> failed: error or turn limit
    running --> cancelled: cancel
    running --> interrupted: time limit, session end
    state "ended" as ended {
        done
        failed
        cancelled
        interrupted
    }
    ended --> queued: steer
```

A task stays `running` while its `verify` command runs. A task that is still queued when the main session ends becomes `interrupted` too. A message continues an ended task as long as its session is loaded or saved.

### How a run ends

Steps 3 and 5 as a picture. The limits only ask at first; a subagent that reports in time ends like any other.

```mermaid
flowchart TD
    work["Subagent works"]
    work -->|"turn or time limit"| wrap["Asked to wrap up"]
    wrap -->|"keeps working"| stop["Stopped"]
    work -->|"final report"| verify{"verify set?"}
    wrap -->|"final report"| verify
    verify -->|"yes"| check["pi-offload runs<br/>the command"]
    check -->|"fails, retries left"| fix["Exit code and output go<br/>back to the subagent"]
    fix --> work
    verify -->|"no"| done(["done"])
    check -->|"passes, or no retries left"| done
    stop -->|"turn limit"| failed(["failed"])
    work -->|"error"| failed
    stop -->|"time limit"| interrupted(["interrupted"])
    work -->|"cancel"| cancelled(["cancelled"])
    done & failed & interrupted & cancelled --> save["Worktree tasks:<br/>changes are committed"]
    save --> finished["finished event"]
```

### How a result reaches the main agent

Step 6 as a picture:

```mermaid
flowchart TD
    finished["Task finished"] --> answered{{"Question answered<br/>while it finished?"}}
    answered -->|"yes"| continues["It continues and<br/>reports at the end"]
    answered -->|"no"| known{{"Read with task_status,<br/>or cancelled by<br/>the main agent?"}}
    known -->|"yes"| nothing["Nothing is sent"]
    known -->|"no"| batch["Short wait for others,<br/>none after a failure"]
    batch --> busy{{"Main agent working?"}}
    busy -->|"no"| idle["A new turn starts<br/>with the results"]
    busy -->|"yes"| turn["Handed over at<br/>the end of its turn"]
    turn --> next["Read with the<br/>next model call"]
    turn -->|"Esc before that"| held["Kept for the next run or<br/>until something new arrives"]
```

Questions and reports from running tasks and notices about stalled ones take the same way from the wait on. Results of tasks that only the user cancelled are added without starting a turn.

## Scratchpad

`createOffload()` owns one `Scratchpad` (core, no UI). Each subagent gets its own instance of the scratchpad extension through `taskExtensions`; the main session gets one too. The extension:

- registers `scratchpad_write` and `scratchpad_read`, and `ask_question` for subagents;
- answers `before_agent_start` with a hidden `offload-scratchpad` message holding the unread entries (and, for subagents, the other active tasks), then moves the reader's position;
- in `"push"` mode sends the unread entries on `turn_end` after a turn with tool calls, with `pi.sendMessage(…, { deliverAs: "steer" })`. pi asks for queued messages right after that event, so they arrive with the next model call. After a turn without tool calls (the final report) nothing is sent: the entry stays unread for the next run. It continues a finished task only if it answers that task's open question (`resumeIfAnswered()` in `offload.ts`).

A note for everyone and a question to the main agent, in `"push"` mode:

```mermaid
sequenceDiagram
    participant A as Subagent t1
    participant P as Scratchpad
    participant B as Subagent t2
    participant M as Main agent

    A->>P: scratchpad_write, for everyone
    P->>B: after its current turn
    P->>M: at the start of its next run
    A->>P: ask_question, for main
    P->>M: wakes it
    Note over A: goes on with other work
    Note over M: knows the answer<br/>or asks the user
    M->>A: task_steer with the answer
    alt t1 is working
        Note over A: reads it before its next model call
    else t1 waits in watch
        Note over A: the wait ends at once
    else t1 has finished
        Note over A: continues and reports again
    end
```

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

## The durable engine

A task's run is a durable task of the main agent's conversation, and the subagent is a conversation below it. Everything a run needs to go on is in two documents, so the next process can continue after a crash:

- **Board**, on the main conversation: the tasks, the queue, the scratchpad and who has read it.
- **Child**, on the subagent's conversation: the signals the run waits for, its working time, its open tool calls.

1. **Start.** `delegate` writes the task to the board and creates its run in the same commit. A call that is repeated after a crash finds the task it made.
2. **Prepare.** The run makes the worktree and sets up the conversation. Hosts replace the second part (`HostHooks.prepare`). Both can be repeated.
3. **Wait.** The run sends the prompt and sleeps until the subagent settles, a clock rings or somebody cancels. At each look it brings the task's numbers up to date from new entries and checks limits and stalls. It looks at least once a minute while there is a limit.
4. **Check and report.** `verify` runs in a phase of its own, which starts again after a crash. The result is sent to the main conversation in the commit that ends the task, so it arrives once.

The phases of a run, as `run.ts` names them:

```mermaid
stateDiagram-v2
    [*] --> setup: a slot is free
    setup --> prompt: worktree and conversation are ready
    prompt --> wait: prompt sent
    wait --> verify: report, verify is set
    verify --> prompt: failed, retries left
    wait --> finish: any other end
    verify --> finish: passed, or no retries left
    finish --> [*]: result sent, next queued task starts
```

"Any other end" is a report without `verify`, an error, a limit or a cancel. The phase is saved with each commit. After a crash the run goes on in the phase it was in, and that phase starts again. A cancel or an error in one of the first four phases leads to `finish`.

**Downtime.** Clocks are absolute times. When a look comes much later than planned, the process was down or the computer asleep. `skipDowntime()` moves the run's clocks on by that time.

**One copy of pi-durable.** The harness knows documents, signals and tasks by the module that made them. The engine imports only types, and the host passes its module in. That is also why the plugin can carry the engine as a bundle.

**Pi Roam.** The plugin offers the tools as a thing of the session with a switch, and installs tasks, hooks and prompt sections beside them. Running tasks go on when the switch is off. Pi Roam loads a model in the worker only when a conversation uses it, so `delegate` cannot check models there; `prepare` does.

## Compatibility

pi-offload uses pi's public extension and SDK API, with one exception. `compat.ts` reads the `ModelRuntime` from `ctx.modelRegistry`, a field that is private in pi's types, because `ExtensionContext` does not offer the runtime. If it disappears, subagents create a runtime from the agent directory instead. They then have the same file-based credentials but not providers registered at runtime. CI tests against the pinned pi version, the oldest supported one and the latest release.

`test/boundaries.test.ts` checks that `src/core/` imports no pi package and `src/durable/` only types. The durable engine is tested with the pinned pi-durable, the plugin with the pinned Pi Roam.
