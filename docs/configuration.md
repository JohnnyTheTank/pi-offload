# Configuration

pi-offload reads two optional JSON files:

| File                       | Scope                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------ |
| `~/.pi/agent/offload.json` | all projects (`$PI_CODING_AGENT_DIR/offload.json` if you moved pi's agent directory) |
| `.pi/offload.json`         | one project; the nearest one from the working directory upwards                      |

The project file is read only in [trusted projects](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md), and its values override the global file. Files are read when a session starts, so after editing one, use `/reload` or start a new session.

Add the schema for completion and validation in your editor:

```json
{
	"$schema": "https://raw.githubusercontent.com/JohnnyTheTank/pi-offload/main/schema/offload.schema.json"
}
```

Unknown keys are ignored with a warning. A value with the wrong type is ignored with an error, and the default applies. pi-offload reports both when the session starts, and `/offload doctor` lists them again.

## Settings

| Key                    | Default     | Meaning                                                                                                                                                                                                                         |
| ---------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subagentModel`        | main model  | Default subagent model, `provider/id[:thinking]`. See [Models](../README.md#models) for what overrides it.                                                                                                                      |
| `models`               | `{}`        | Model per tier: `{ "fast": "…", "standard": "…", "strong": "…" }`, each `provider/id[:thinking]`. The main agent picks a tier per task. See [Model routing](../README.md#model-routing).                                        |
| `defaultAgent`         | `"general"` | Agent used when `delegate` names none.                                                                                                                                                                                          |
| `maxConcurrent`        | `4`         | Subagents running at the same time (1–64). More tasks wait in a queue.                                                                                                                                                          |
| `maxRetained`          | `8`         | Finished tasks whose sessions stay loaded. The ones that finished longest ago are released and reopened from disk when continued.                                                                                               |
| `maxTurns`             | `200`       | Model turns per run. At the limit the subagent is asked to wrap up, after a turn with tool calls (a final answer is left alone). Turns that failed or were aborted do not count. `0` means no limit.                            |
| `graceTurns`           | `3`         | Turns after the wrap-up request before the run is aborted and marked failed.                                                                                                                                                    |
| `timeoutMinutes`       | `0`         | Working time per run. Time spent waiting in `watch` does not count. At the limit the subagent is asked to wrap up; if it keeps working, the run is stopped and marked `interrupted`, and `/steer` continues it. `0` means none. |
| `verifyRetries`        | `1`         | When a task's `verify` command fails, the task continues this many times to fix it before it is reported. `0` reports the failure at once.                                                                                      |
| `stallToolMinutes`     | `5`         | Tell the main agent once when a subagent's tool call (other than `watch`) has run this long. The task keeps running. `0` turns it off.                                                                                          |
| `stallIdleMinutes`     | `10`        | Tell the main agent once when a subagent has made no progress this long: no tool call succeeded that was not a repeat. Time in `watch` does not count. `0` turns it off.                                                        |
| `headlessWaitMinutes`  | `30`        | In print and json mode (`pi -p`), the main run waits for background tasks before it ends, then answers their results. After this many minutes the tasks are cancelled. `0` means no limit.                                      |
| `resultMaxChars`       | `8000`      | Result characters put into the main agent's context. Longer results are truncated, and the full text is written to a file named in the message.                                                                                 |
| `reportUsage`          | `true`      | Record each subagent model call in the main session (`kind: "subagent"`), so pi's footer and session totals include subagent tokens and cost.                                                                                   |
| `persistSessions`      | `true`      | Save subagent sessions under `~/.pi/agent/offload/sessions/`, so tasks can be continued after a restart.                                                                                                                        |
| `sessionRetentionDays` | `30`        | Delete saved subagent sessions not touched for this many days. `0` keeps them.                                                                                                                                                  |
| `extensions`           | `"inherit"` | `"inherit"`: subagents load the same extensions as the main agent. `"none"`: only pi's built-in tools.                                                                                                                          |
| `mcp`                  | `true`      | Connect MCP servers in subagents.                                                                                                                                                                                               |
| `scratchpad`           | `"push"`    | Shared [scratchpad](scratchpad.md). `"push"`: running subagents get new entries before their next step. `"pull"`: only when a run starts and with `scratchpad_read`. `"off"`: no scratchpad tools and no `ask_question`.        |
| `delegationPrompt`     | `true`      | Add the delegation rules to the main agent's system prompt. Turn off if you only want to delegate on request.                                                                                                                   |
| `widget`               | `true`      | Show active tasks above the editor.                                                                                                                                                                                             |
| `shortcut`             | `"alt+o"`   | Key that opens the task browser. `""` disables it. Read from the global file only, when pi starts.                                                                                                                              |

## Where a value comes from

From lowest to highest precedence:

1. built-in defaults
2. `~/.pi/agent/offload.json`
3. `.pi/offload.json` (trusted projects only)
4. `createOffload({ config })` in an SDK host

`/offload config` prints every setting with its value and source.

## Related pi flags and variables

| Flag or variable                          | Effect                                                   |
| ----------------------------------------- | -------------------------------------------------------- |
| `--subagent-model provider/id[:thinking]` | Subagent model for this run. Overrides `subagentModel`.  |
| `PI_OFFLOAD_SUBAGENT_MODEL`               | Same, as an environment variable. The flag wins over it. |
| `--no-extensions`, `--no-mcp`             | Apply to subagents too.                                  |
| `--no-skills`, `--no-context-files`       | Apply to subagents too.                                  |
