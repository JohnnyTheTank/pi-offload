# Changelog

All notable changes to pi-offload are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/). pi shows the entries newer than your installed version after an update.

## [Unreleased]

## [0.8.0] - 2026-12-23

The first release on npm.

### Added

- `pi-offload/durable`: background subagents for hosts on pi-durable, with the same tools, agents, limits, checks, worktrees, scratchpad and questions. Tasks go on by themselves after a restart of the process. See [docs/durable.md](docs/durable.md).
- A plugin for Pi Roam in [`roam/`](roam/README.md) (package `pi-offload-roam`), with settings in the app.
- `pi-offload/core`: the parts both engines share, without any pi package.
- Queue control for SDK hosts. `tasks.setScheduler(fn)` lets the host decide which queued tasks start and in which order (hold the queue, pause single tasks, run one task alone), and `tasks.schedule()` asks again when the answer may have changed. `tasks.requeue(id)` puts a task that ended before its first run back in the queue, e.g. one that was still queued when the host stopped. Without a scheduler nothing changes: queued tasks start oldest first. See [docs/sdk.md](docs/sdk.md#controlling-the-queue).
- `tasks.saved(id)` for SDK hosts: resolves once a task that just ended has committed its worktree changes. A task says `done` before that, so a diff or apply right away could find the branch empty.
- SDK hosts get `offload.config()`, `offload.agents()` and `offload.doctor()`, and the public API exports `applyWorktree`, `listOffloadWorktrees`, `findAgent`, `formatAgentList`, `doctorReport` and `configReport`, so a host's own UI can show the settings, the agents and the doctor report and apply a worktree task.
- Prompt template `/review-loop <change>`: a `worker` makes the change, a `reviewer` reviews it, and P0 or P1 findings go back to the same worker, for at most three rounds.
- `/offload apply <id>` brings a worktree task's changes into your checkout as uncommitted changes: no merge commit, nothing staged, and nothing changed if part of the diff does not fit.
- Verify gate: `delegate({ verify: "npm test" })` or `verify:` in an agent file. pi-offload runs the command in the task's directory when the subagent is done. A failure goes back to the subagent to fix (config key `verifyRetries`, default 1), and the result reports the outcome with the end of the output.
- Shared scratchpad. Subagents post notes for each other with `scratchpad_write` and read them with `scratchpad_read`. Running subagents receive new entries before their next model call; tasks that start later see unread entries when they begin; a finished task is woken only by the answer to a question it asked. The main agent sees new entries at the start of its next turn and can write too. Entries survive `/reload` and restarts. See [docs/scratchpad.md](docs/scratchpad.md).
- `/scratchpad [text]` shows the scratchpad or posts a note to all running tasks. In the task browser, <kbd>n</kbd> opens the scratchpad and <kbd>w</kbd> writes an entry. Received entries show in a task's transcript.
- Config key `scratchpad`: `"push"` (default), `"pull"` or `"off"`.
- `offload.scratchpad`, the `offload:note` event, `scratchpadExtension()` and the `taskExtensions` subagent option for SDK hosts.
- A web demo in `demo/web` built with assistant-ui: chat with the main agent, cards for delegated tasks and their results, and a task panel with live transcripts, steering, continuing and cancelling. `npm run demo:web:mock` runs it with scripted models and no API key. See [demo/README.md](demo/README.md).
- The web demo has a Scratchpad tab with all entries and a form to post a note to all tasks, and shows received entries in a task's transcript.
- The web demo shows reports and questions of running tasks as their own cards in the chat, and marks a task that waits in `watch` with what it waits for. The task list and widget name a watch by its file or command and pattern (`logs/server.log /ERROR/`).
- `watch` without `file` and `command` waits only for a message. A subagent that asked a question and has done everything else waits for the answer this way, without model calls, instead of finishing and being continued later. Such a wait called in the same step as other tool calls returns at once, so the subagent sees their results before it waits.
- `watch` tool for subagents: wait for a matching line in a file, or for a command's output to match or change, without model calls while waiting. A message for the task ends the wait, so a watching task stays steerable. A second watch of a file continues where the first stopped. See [docs/watching.md](docs/watching.md).
- Model routing. The main agent gives each task a tier (`fast`, `standard`, `strong`) with the new `tier` parameter of `delegate`, and the config key `models` maps tiers to models. A tier without a model uses the default model with less or more thinking. Agent files can set `tier:`. `/offload doctor` lists what each tier runs on.
- Questions that block nobody. A subagent asks the user (through the main agent) or another task with `ask_question` and keeps working. The answer reaches it while it runs, or continues it after it has finished. Open questions show in the task list and in the task's result.
- Reports to the main agent. A subagent that writes a scratchpad entry with `to: ["main"]` wakes the main agent while the task keeps running. A task that watches a log, a terminal or a build can tell you what it sees as it happens.
- In print and json mode (`pi -p`), the main run waits for background tasks and answers their results before pi exits. Before, the tasks were stopped when the process ended. Config key `headlessWaitMinutes` (default 30) caps the wait; the SDK option `waitForTasks` turns it on or off.
- `TaskManager.continueRefusal(id)`, `TaskManager.markRead(id)` and the `read` event for SDK hosts.
- Stall reports. When a subagent's tool call has run for 5 minutes, or it has made no progress for 10 (no successful tool call that is not a repeat), the main agent is told once and the task keeps running. Time in `watch` does not count. Config keys `stallToolMinutes` and `stallIdleMinutes`, the `stalled` event and `offload:stalled`.
- A built-in `worker` agent for clearly scoped changes: the smallest correct edit, questions about decisions the task does not settle, and a report with changed files and the checks it ran.
- Agents from pi packages: a package lists agent files in `package.json` under `pi.subagents.agents` (or the top-level `pi-subagents.agents` other extensions read). pi-offload reads them from installed packages only, and only paths inside the package.
- Agent files in `~/.agents/agents` and in `.agents/agents` from the git root down to the working directory.
- `disallowed_tools` in agent files: a denylist applied after the allowlist, extension and MCP tools included.
- A `tune-models` skill that picks a model for each tier from current rankings and the providers you have, and writes `offload.json` after you agree.
- `/offload doctor` shows each agent's file and every location searched.
- Results say how many tool calls failed without a later success, how full the subagent's context is and how often it was compacted, so the main agent can tell whether a task is worth continuing. `task_status` and the task browser show the context too.
- `/offload doctor` shows pi-offload's own version and the platform. It says so when no model is set up, when pi is older than 1.10, and when another extension starts subagents too.
- An animated demo in the README, recorded from pi's real TUI with scripted models (`npm run demo:video`).

### Changed

- The task browser shows a task's open question, in the list and in its detail view.
- The TUI shows a delegated task in one line (`t1 started · model · verify: npm test`). Before, it showed the text meant for the model. Expand the tool call to see it.
- Token counts no longer add up cache reads. Each model call reads the whole cached prefix again, so long tasks showed many times the tokens they used. Cache reads are shown apart (`+50k cached`); cost was correct before and is unchanged.
- The wrap-up request at the turn limit is sent only after a turn with tool calls, and turns that failed or were aborted do not count toward the limit. A result that was asked to wrap up says so.
- A failed task is reported at once, without the batch window.
- Worktree tasks start from your checkout as it is: uncommitted and new files are in a snapshot commit on top of `HEAD`, built in a temporary index, so your index, stash and branch stay untouched. The result message says to apply such a task's changes instead of merging, which would commit the snapshot too.
- `timeoutMinutes` counts working time: the clock stops while a task waits in `watch`. At the limit the subagent is asked to wrap up instead of being aborted at once, and a run that keeps working is stopped as `interrupted`, so it can be continued.
- When more sessions are loaded than `maxRetained`, those whose results the main agent has read are released first. Tasks with an open question or an unread result stay loaded longer.
- A result with an open question says when the task can no longer be continued, instead of always offering `task_steer`.
- The built-in `scout` and `reviewer` have sharper prompts with a fixed report shape: the scout ends with where to start, the reviewer reports only defects with evidence, labelled P0–P2, and a merge verdict.
- Subagents are told to ask with `ask_question` about decisions that are not theirs instead of guessing, that a pending check has not passed, and to keep long command output out of their context.
- Agent names are matched case-insensitively when one file overrides another, as they already were in `delegate`.
- Agents with a tool allowlist also get `scratchpad_write` and `scratchpad_read`.
- The main agent's rules are a system prompt section with the same text on every run, and the list of running tasks is no longer part of the prompt. The provider's prompt cache now stays valid between runs, which lowers the main agent's cost and latency.
- Subagents get everything queued for them (a steer, scratchpad entries, the wrap-up request) with their next model call. Before, each message took one model call.
- Scratchpad entries reach a running subagent after a turn with tool calls, all in one message.
- Results and reports that become ready while the main agent works are handed over as one message at the end of its turn.
- The scratchpad write limit is 30 entries in 10 minutes per task (it was 30 per run), so a long watch task can keep reporting.
- `maxRetained` defaults to 8 (it was 20), and the sessions that finished longest ago are released first.

### Fixed

- When several results arrived in one message, each was cut to its share of `resultMaxChars`, and the cut part was in no file unless the result was longer than the whole limit. Now every cut result has its file.
- A finished task that was continued and then gave a short result still named the file of its earlier, long result.
- Subagents did not get the user's `APPEND_SYSTEM.md`.
- Subagents in a worktree were told that uncommitted changes of the checkout are missing. They are there since worktree tasks start from a snapshot; what is missing are later changes and ignored files.
- Without saved sessions, two pi processes could overwrite each other's files with full results.
- In `pi -p` and json mode, the result of a worktree task no longer says the checkout stays until the task is cleaned up, and no longer offers `/offload apply`: pi exits with the run and removes the worktree. It says so and gives the `git diff … | git apply` command instead; the branch keeps the changes.
- The wrap-up request could arrive during a subagent's final answer, start another turn and replace its report.
- A result the main agent had read with `task_status` while it waited for the batch window was delivered a second time.
- Results and reports that were on their way to the main agent when the user pressed Esc were lost: pi's TUI clears queued messages on Esc. They now come with the next run.
- A task cancelled while its run was starting kept running unseen. The same happened when pi shut down at that moment.
- A scratchpad entry that arrived during a subagent's final answer caused another turn and replaced the task's result with the reply to the entry.
- A steer sent while a task saved its changes could reopen the task without its context, lose the work in its worktree or be dropped when a second steer followed.
- A steer that arrived while a run was closing started a run nobody tracked.
- A scratchpad entry written while a run was starting, or older than a filtered `scratchpad_read`, was marked as read without being shown.
- A task that was still saving its changes when the session ended was restored as interrupted, and a result not yet handed to the main agent was lost.

## [0.2.0] - 2026-12-19

The project is now called pi-offload (it was pi-dispatch).

### Added

- Subagents load the same extensions, MCP servers, skills and context files as the main agent, including extensions passed with `pi -e`. pi-offload itself is left out, so subagents cannot delegate further.
- Dialogs that subagent extensions open (permission prompts, MCP sign-in) appear in the TUI, labelled with the task and shown one at a time.
- Agent definitions: built-in `general`, `scout` and `reviewer`, plus markdown files in `~/.pi/agent/agents/` and `.pi/agents/`. They set the model, thinking level, tool allowlist, turn limit, isolation and prompt. `delegate` takes an `agent` parameter.
- Git worktree isolation with `isolation: "worktree"`: one branch per task, committed on finish, removed on cleanup.
- Task browser overlay (`/tasks`, <kbd>Alt</kbd>+<kbd>O</kbd>) with a live transcript, steering, continuing and cancelling.
- Tasks survive restarts. Records are saved in the main session and subagent sessions on disk, so tasks can be continued after `/resume` or a restart.
- Turn budget (`maxTurns` with a wrap-up request and `graceTurns`) and an optional per-run timeout.
- Subagent tokens and cost are recorded in the main session, so pi's footer and totals include them.
- Results that finish together arrive as one message. Long results are also written to a file.
- Config files `~/.pi/agent/offload.json` and `.pi/offload.json` with validation, a JSON schema, and `/offload config` to show each value's source.
- `/offload doctor`, `/offload agents`, `/offload log <id>`.
- `task_status` takes `log` to show the last transcript entries. `task_cancel` takes `all`.
- `tasks.transcript(id)` and events on `pi.events` (`offload:created`, `offload:started`, `offload:updated`, `offload:steered`, `offload:usage`, `offload:finished`) for SDK hosts and other extensions.
- Renderers for the tools and result messages.
- Compiled output in `dist/` with type declarations for SDK hosts.

### Changed

- `createDispatch()` is now `createOffload()`. `maxConcurrent`, `maxRetained` and `resultMaxChars` moved into `config`.
- Environment variables are now `PI_OFFLOAD_SUBAGENT_MODEL` and `PI_OFFLOAD_MODEL` (demo).
- Message types are now `offload-result` and `offload-note`.
- Subagent tools default to the tools pi's settings give the main agent.

### Fixed

- Late results after the host disposed the session no longer crash the process.

## [0.1.0] - 2026-12-19

### Added

- First version as pi-dispatch: `delegate`, `task_status`, `task_steer` and `task_cancel` tools; `/tasks`, `/steer` and `/cancel` commands; a widget; subagents as in-process SDK sessions; separate subagent model with `--subagent-model`; an SDK demo host and a playground.

[Unreleased]: https://github.com/JohnnyTheTank/pi-offload/compare/v0.8.0...HEAD
[0.8.0]: https://github.com/JohnnyTheTank/pi-offload/releases/tag/v0.8.0
