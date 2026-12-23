# Troubleshooting

Start with `/offload doctor`. It shows the pi and Node versions, the default subagent model, config and agent files with their problems, what subagents inherit, saved sessions, and stale worktrees.

## The main agent does everything itself

- Check that `delegationPrompt` is not turned off (`/offload config`).
- Some models follow the delegation rules less closely. Ask directly ("delegate this"), or use a stronger main model.
- Small requests are meant to stay with the main agent: one or two quick tool calls are faster than a subagent.

## A subagent cannot find a tool, extension or MCP server

- `/offload config`: `extensions` must be `"inherit"` and `mcp` must be `true`.
- Did you start pi with `--no-extensions` or `--no-mcp`? Subagents follow these flags.
- Does the task use an agent with `tools:`? That list is a strict allowlist. Add extension and MCP tools by their exact names (`mcp__github__search_code`).
- Project extensions, agents and `.pi/mcp.json` load only in trusted projects.
- In an SDK host, pi's MCP extension reads `mcp.json` from `PI_CODING_AGENT_DIR` or `~/.pi/agent`, not from a custom `agentDir`.

## "No credentials" or the wrong provider in subagents

Subagents share the main session's model runtime. If `/offload doctor` says it could not reach it, subagents use `~/.pi/agent/auth.json` and environment variables instead. Log in with `pi auth login <provider>` (or `/login` inside pi), or pass `modelRuntime` in an SDK host. A subagent model from another provider (`--subagent-model`) needs its own credentials.

## A task stopped with "turn limit"

The subagent reached `maxTurns`, was asked to wrap up, and did not finish within `graceTurns`. Raise `maxTurns` in `offload.json` or in the agent file, or split the task. `/steer <id> continue` continues it with its context.

## Tasks were "interrupted"

Either the session that owned them ended (you used `/reload`, `/new`, `/resume`, `/fork`, or quit), or the task went on working after its time limit (`timeoutMinutes`). The task's error says which. Resume the session if it ended, and `/steer <id> <message>` to continue. After a restart this works only with `persistSessions` on, which is the default.

## "cannot be continued"

The task has no session to go on with. Either it was released (more than `maxRetained` finished tasks) and not saved, because `persistSessions` is `false`, or the task ended before its session existed, for example because its worktree or model could not be set up. Start a new task instead.

## Worktree errors

- "needs a git repository": the working directory is not inside a repository.
- "needs at least one commit": the repository is empty. Commit something first.
- A subagent in a worktree misses files: ignored files (`node_modules`, build output, `.env`) are not copied, and changes you make after the task started do not reach it. Let the subagent install or create what it needs. Uncommitted changes from before the start are there.
- Leftover `offload/*` worktrees after a crash: `/offload doctor` lists them with the command to remove each.

## Two tasks overwrote each other's changes

Without isolation, subagents share the working tree. Use `isolation: "worktree"` for parallel edits, or ask the main agent to run them one after another.

## Tasks don't use the scratchpad, or use it too much

Subagents post when the task calls for coordination. If parallel tasks depend on each other, say so in the task ("t2 will need the endpoint names; post them on the scratchpad"). If they chat too much, set `"scratchpad": "pull"` (no delivery while running) or `"off"`. A subagent can write at most 30 entries in 10 minutes. An agent with its own `tools:` list still gets the scratchpad tools, `ask_question` and `watch`.

A task that needs something from another one should ask with `ask_question` and `to: ["t2"]`, then wait with [`watch`](watching.md#waiting-for-an-answer). The answer ends the wait, or continues the task if it has finished. Any other entry does not continue a finished task: use `/steer`.

## A watch task reports only when it is done

The main agent is woken by a scratchpad entry only when a task addresses it (`to: ["main"]`) and `scratchpad` is `"push"`. The main agent is told to ask for that in watch tasks; if a task still keeps its findings for the final report, say it in your request ("tell me about every error as it appears") or steer the task: `/steer t1 report each finding to main right away`.

A subagent that runs one long command (`tail -f`, `sleep 600`) cannot report or receive anything until the command ends. Subagents are told to wait with the [`watch` tool](watching.md) instead; if one does not, steer it: `/steer t1 use the watch tool instead of sleep`.

## A watch task uses many turns

The task polls with `sleep` and `tail` instead of calling `watch`; every poll is a model call. Open its transcript in `/tasks` to see which tool it uses. A weak model on the `fast` tier is the usual cause: name a better one in `models.fast`, or say "use the watch tool" in your request.

## The main agent is slow to react

Every reaction of the main agent is a model call with its whole conversation. A main model with high thinking takes many seconds to delegate or to pass on a message. Use a fast model or a low thinking level for the main agent and put the strong model on the subagents (`subagentModel`, or `model:` in an agent file). `npm run test:live:audit` in the repository measures the latencies for your models.

## The task browser shortcut does nothing

Another extension or your keybindings may use <kbd>Alt</kbd>+<kbd>O</kbd>. Set `"shortcut"` in `~/.pi/agent/offload.json` and restart pi. `/tasks` always works. Some terminals send <kbd>Alt</kbd> combinations only when "Option as Meta" (macOS) is on.

## Reporting a bug

Run `/offload doctor` and include its output, your pi version, and the steps to reproduce. Leave out API keys and private paths. The [issue template](https://github.com/JohnnyTheTank/pi-offload/issues/new/choose) asks for the rest.
