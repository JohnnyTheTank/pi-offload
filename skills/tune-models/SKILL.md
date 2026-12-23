---
name: tune-models
description: Choose a model for each pi-offload tier (fast, standard, strong) from current public rankings and the user's available models, and write the choice to offload.json after the user confirms. Use when the user asks which models their background subagents should use, or to set up or refresh the tiers.
---

# Tune pi-offload's model tiers

pi-offload routes each background task to a tier: `fast` (watching, lookups, mechanical edits), `standard` (normal coding and research) and `strong` (hard debugging, design, risky changes). The config key `models` maps each tier to a model, `provider/id[:thinking]`. This skill picks those models.

## Steps

1. **Read the current state.**
   - Read `~/.pi/agent/offload.json` and, in the project, `.pi/offload.json` for the current `models`. Either file may be missing. The project's file wins.
   - Run `pi --list-models` in the shell: it lists the models the user has credentials for. Only these are candidates.
   - You cannot run slash commands. If you need to know what each tier runs on now, ask the user for the output of `/offload doctor`.

2. **Research in parallel.** Use `delegate` to start two or three background tasks with `tier: "fast"`, each covering different public sources for coding-agent quality and price: for example an agentic coding benchmark, a general model leaderboard and the providers' price pages. Each task reports, for every candidate model it finds, its rank or score and its price per million input and output tokens, with the source URL and the date of the data. If the subagents have no web access, say so and work from what the user tells you.

3. **Pick one model per tier**, by role:
   - `strong`: the best-ranked candidate for agentic coding. Price matters least here.
   - `standard`: the cheapest candidate that at least two sources rank close to the top.
   - `fast`: the cheapest candidate that still handles tool calls reliably. Prefer a low thinking level (`:low`).

   Do not pick a model that only one source ranks well. When sources disagree, say so.

4. **Show the result and ask.** Present a table: tier, chosen model, why (ranks, price), and the current value. Ask whether to write it, and to which file: `~/.pi/agent/offload.json` (all projects) or `.pi/offload.json` (this project).

5. **Write only after the user agrees.** Merge into the existing file, change only `models`, keep every other key. Then tell the user to run `/reload`, and `/offload doctor` to see what each tier runs on.
