# Backlog

Ideas from other pi subagent extensions that pi-offload has not adopted yet. None of them is planned; each needs a design of its own first.

| Idea                               | What it would do                                                                                                       | Seen in                   |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| Snapshot worktrees, `task_apply`   | Start a worktree from the working tree including uncommitted changes, and apply a task's diff back with one tool call. | @deathbeam/pi-delegate    |
| `resultSchema` and `submit_result` | Let the main agent ask for a structured result that is validated before the task counts as done.                       | @howarewoo/pi-subagents   |
| Verify gate                        | Run a command on the host (tests, lint) after a task and report its result with the task's.                            | pi-subagents (nicobailon) |
| Tools through the parent           | Run a subagent's tool calls with the main session's `executeTool`. Needs a spike: is that context still valid later?   | @howarewoo/pi-subagents   |
| RPC over `pi.events`               | A versioned request/response protocol so other extensions can start and query tasks.                                   | @tintinweb/pi-subagents   |
| `@task` mentions                   | Address a running task from the editor with `@t3`.                                                                     | pi-subagents (nicobailon) |
| Agent memory                       | A file per agent that its tasks read and add to.                                                                       | @tintinweb/pi-subagents   |
| Transcript with pi components      | Render a task's transcript with pi's own message components instead of our renderer.                                   | @gotgenes/pi-subagents    |
| Forked context                     | Start a subagent with a copy of the main conversation, for an "oracle" that knows what was discussed.                  | @tintinweb/pi-subagents   |
| `/review-loop`                     | A prompt template that alternates a worker and a reviewer until the reviewer finds nothing.                            | pi-subagents (nicobailon) |
| Rescue scan                        | At start, find `offload/*` branches whose worktree is gone and offer to keep or delete them.                           | @deathbeam/pi-delegate    |
