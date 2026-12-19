# Agents

An agent is a preset for subagents: a description the main agent reads, plus an optional model, tool allowlist, turn limit, isolation and prompt. `delegate` takes an `agent` parameter, and the main agent chooses one from the list in its system prompt.

## Built-in agents

| Agent      | Tools                    | Prompt                                                                                   |
| ---------- | ------------------------ | ---------------------------------------------------------------------------------------- |
| `general`  | same as the main agent   | none beyond the subagent rules. The default.                                             |
| `scout`    | `read grep find ls`      | explore quickly, report files with line numbers and how they connect, change nothing     |
| `reviewer` | `read grep find ls bash` | find real problems ordered by severity with `file:line`; run tests if useful, never edit |

A file with the same name overrides a built-in agent.

## Your own agents

Agents are markdown files with YAML frontmatter. The body is the agent's system prompt.

| Location                       | Scope                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------ |
| `~/.pi/agent/agents/<name>.md` | all projects                                                                   |
| `.pi/agents/<name>.md`         | one project, nearest from the working directory upwards, trusted projects only |

A project agent overrides a user agent of the same name, and both override built-ins. pi-offload reads agent files when a session starts; use `/reload` after a change. `/offload agents` lists what it found, and `/offload doctor` shows files that failed to parse.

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

### Fields

| Field                        | Default                     | Meaning                                                                                                                                                         |
| ---------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                       | file name                   | Letters, digits, `-`, `_` and `.`. Matched case-insensitively.                                                                                                  |
| `description`                | empty                       | What the agent is for. The main agent reads this to decide when to use it, so make it specific.                                                                 |
| `model`                      | the default subagent model  | `provider/id[:thinking]`, or `inherit` for the default.                                                                                                         |
| `thinking`                   | from `model` or the default | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`.                                                                                                    |
| `tier`                       | `standard`                  | `fast`, `standard` or `strong`: the [model tier](../README.md#model-routing) for this agent's tasks when the `delegate` call names none.                        |
| `tools`                      | all tools of the main agent | A strict allowlist, as a comma-separated string or a YAML list. It applies to extension and MCP tools too: name those exactly, e.g. `mcp__github__search_code`. |
| `max_turns` (`maxTurns`)     | `maxTurns` from the config  | Turn limit for this agent. `0` means no limit.                                                                                                                  |
| `isolation`                  | `none`                      | `worktree` runs every task of this agent in its own git worktree.                                                                                               |
| `prompt_mode` (`promptMode`) | `append`                    | `append` adds the body after pi-offload's subagent rules. `replace` uses only the body.                                                                         |

The field names match pi's subagent example and other pi subagent extensions, so many existing agent files work unchanged.

## Precedence

For one task, the most specific setting wins:

- **Model:** the `delegate` call's `model`, then the agent's `model`, then the model of the tier (the call's `tier`, else the agent's `tier`, else `standard`), then the [configured default](../README.md#models).
- **Thinking level:** the same order as the model. Within one step, a separate `thinking` value wins over a level written into that step's model (`…:high`). If no step sets a level, the main agent's level applies.
- **Isolation:** the `delegate` call's `isolation`, then the agent's `isolation`.

## What every subagent is told

Unless an agent uses `prompt_mode: replace`, each subagent's system prompt ends with these rules:

- Work autonomously to completion. Don't ask questions; make reasonable assumptions and state them.
- Messages that arrive while it works override earlier instructions.
- Leave changes it did not make alone, because other subagents may work in the same directory.
- Finish with a concise report: what it did, files changed, results of checks, open issues.
