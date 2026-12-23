# Agents

An agent is a preset for subagents: a description the main agent reads, plus an optional model, tool allowlist, turn limit, isolation and prompt. `delegate` takes an `agent` parameter, and the main agent chooses one from the list in its system prompt.

## Built-in agents

| Agent      | Tools                    | Prompt                                                                                                                                                       |
| ---------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `general`  | same as the main agent   | none beyond the subagent rules. The default.                                                                                                                 |
| `scout`    | `read grep find ls`      | find the smallest context the next step needs; report Files, Key code, How it fits together and Start here; change nothing                                   |
| `reviewer` | `read grep find ls bash` | report only defects backed by evidence, labelled P0–P2 with `file:line`; for a diff only what it introduces; end with a merge verdict; run tests, never edit |
| `worker`   | same as the main agent   | the smallest correct change; ask about decisions the task does not settle; never claim success without edits; report Implemented, Changed files, Validation  |

A file with the same name overrides a built-in agent.

The prompt template `/review-loop <change>`, shipped with pi-offload, runs `worker` and `reviewer` in a loop: the worker makes the change (with a `verify` command if the project has a quick check), a reviewer reviews the uncommitted diff, and P0 or P1 findings go back to the same worker with `task_steer`. It stops when the reviewer finds nothing that blocks a merge (no P0 or P1), or after three rounds.

## Your own agents

Agents are markdown files with YAML frontmatter. The body is the agent's system prompt.

| Location                       | Scope                                                                                           |
| ------------------------------ | ----------------------------------------------------------------------------------------------- |
| installed pi packages          | all projects (user packages) or one project (project packages, trusted projects only)           |
| `~/.agents/agents/<name>.md`   | all projects, shared with other agent tools                                                     |
| `~/.pi/agent/agents/<name>.md` | all projects                                                                                    |
| `.agents/agents/<name>.md`     | one project: every such directory from the git root down to the working directory, trusted only |
| `.pi/agents/<name>.md`         | one project, nearest from the working directory upwards, trusted projects only                  |

Later rows win: a project agent overrides a user agent of the same name, a user agent overrides a package's, and all of them override built-ins. Among `.agents/agents` directories, the one nearest the working directory wins. pi-offload reads agent files when a session starts; use `/reload` after a change. `/offload agents` lists what it found, and `/offload doctor` shows files that failed to parse.

```markdown
---
name: migrator
description: Migrates one module from the old API client to the new one, with tests
model: anthropic/claude-sonnet-5-5:medium
tools: read, grep, find, ls, edit, write, bash
max_turns: 60
isolation: worktree
---

You migrate code from `legacyClient` to `apiClient`. Keep behaviour identical, update the
tests of every file you touch, and run them before you finish.
```

More examples are in [examples/agents](../examples/agents).

### Agents in pi packages

A pi package lists its agent files or directories in `package.json`:

```json
{
	"pi": {
		"extensions": [],
		"subagents": { "agents": ["./agents"] }
	}
}
```

pi-offload reads this from the packages pi has installed (`pi install`), not from `node_modules`. Paths must stay inside the package. A package that ships only agents needs the empty `extensions` list; without it pi tries to load the package itself as an extension. The same key (and the older top-level `"pi-subagents": { "agents": [...] }`) is read by other pi subagent extensions, so one package can serve all of them.

### Fields

| Field                        | Default                     | Meaning                                                                                                                                                                                                                   |
| ---------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                       | file name                   | Letters, digits, `-`, `_` and `.`. Matched case-insensitively.                                                                                                                                                            |
| `description`                | empty                       | What the agent is for. The main agent reads this to decide when to use it, so make it specific.                                                                                                                           |
| `model`                      | the default subagent model  | `provider/id[:thinking]`, or `inherit` for the default.                                                                                                                                                                   |
| `thinking`                   | from `model` or the default | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`.                                                                                                                                                              |
| `tier`                       | `standard`                  | `fast`, `standard` or `strong`: the [model tier](../README.md#model-routing) for this agent's tasks when the `delegate` call names none.                                                                                  |
| `tools`                      | all tools of the main agent | A strict allowlist, as a comma-separated string or a YAML list. It applies to extension and MCP tools too: name those exactly, e.g. `mcp__github__search_code`. pi-offload's own tools for subagents (scratchpad, `ask_question`, `watch`) stay available.                                                           |
| `verify`                     | none                        | A shell command pi-offload runs in the task's directory after each run, e.g. `npm test`, for at most 10 minutes. A failure goes back to the subagent to fix (`verifyRetries`); the outcome is in the result. The `delegate` call's `verify` wins. |
| `disallowed_tools`           | none                        | A denylist of tool names or patterns, applied after `tools`, extension and MCP tools included. Easier than an allowlist for "everything except `bash`".                                                                   |
| `max_turns` (`maxTurns`)     | `maxTurns` from the config  | Turn limit for this agent. `0` means no limit.                                                                                                                                                                            |
| `isolation`                  | `none`                      | `worktree` runs every task of this agent in its own git worktree.                                                                                                                                                         |
| `prompt_mode` (`promptMode`) | `append`                    | `append` adds the body after pi-offload's subagent rules. `replace` uses the body instead of these rules.                                                                                                                                   |

The field names match pi's subagent example and other pi subagent extensions, so many existing agent files work unchanged.

## Precedence

For one task, the most specific setting wins:

- **Model:** the `delegate` call's `model`, then the agent's `model`, then the model of the tier (the call's `tier`, else the agent's `tier`, else `standard`), then the [configured default](../README.md#models).
- **Thinking level:** the same order as the model. Within one step, a separate `thinking` value wins over a level written into that step's model (`…:high`). If no step sets a level, the main agent's level applies, with at most `low` for a `fast` task and at least `high` for a `strong` one.
- **Isolation:** the `delegate` call's `isolation`, then the agent's `isolation`.

## What one task can set

The main agent fills in these parameters of `delegate`. You can ask for any of them in plain words ("in a worktree", "check it with npm test", "use Opus for this").

| Parameter            | Meaning                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------- |
| `title`, `task`      | A short label, and the complete instructions: the subagent does not see your conversation.                     |
| `agent`              | The agent to use. Default: `defaultAgent` from the config.                                                     |
| `cwd`                | Working directory, relative to the main agent's.                                                               |
| `isolation`          | `worktree` for a [git worktree](worktrees.md) of its own.                                                      |
| `verify`             | A shell command that checks the work. pi-offload runs it, for at most 10 minutes.                              |
| `tier`               | `fast`, `standard` or `strong`. See [Model routing](../README.md#model-routing).                               |
| `model`, `thinking`  | Only when you ask for a certain model or level.                                                                |

## What every subagent is told

A subagent's system prompt is pi's own, with your `APPEND_SYSTEM.md` if you have one, then pi-offload's rules, then the agent's prompt, then a note about the worktree if the task has one. An agent with `prompt_mode: replace` leaves out the rules:

- Work autonomously to completion. For details the task leaves open, make reasonable assumptions and state them.
- Ask with `ask_question` about decisions that are not its own (scope, behaviour users would notice, anything risky or hard to undo), and keep doing the rest meanwhile.
- Messages that arrive while it works override earlier instructions.
- Leave changes it did not make alone, because other subagents may work in the same directory.
- A check it did not run, or one still pending (CI, a deploy), has not passed.
- Write long command output to a file and read its end.
- Finish with a concise report: what it did, files changed, results of checks, open issues.
