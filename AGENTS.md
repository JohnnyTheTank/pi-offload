# Notes for coding agents

pi-offload is a pi extension (TypeScript, ESM, Node 22.19+). It runs background subagents as in-process pi SDK sessions. A second engine runs them as pi-durable tasks, and `roam/` is a plugin for Pi Roam on top of it.

## Commands

- `npm run check`: Biome, tsc and vitest with coverage. Run it before you finish.
- `npm test -- test/<file>.test.ts`: one test file.
- `npm run format`: fix formatting.
- `npm run build:roam`: bundles the durable engine into `roam/src/engine/`. Run it after you change `src/core/` or `src/durable/`, before the checks in `roam/`.
- In `roam/` (needs Node 26.15.1 and `npm install` there): `npm run check`, `npm test`, `npm run test:page`.
- `npm run schema`: after you change `ConfigSchema` in `src/core/config.ts`.

## Layout

- `src/core/`: works under every engine and imports no pi package (`test/boundaries.test.ts` checks it). Types, config, agent files, limits, texts, tool descriptions, worktrees, scratchpad, watch. What it needs from the machine goes through `WorkHost` (`host.ts`).
- `src/sdk/`: the pi SDK engine: the task manager, subagent sessions, the store, model and package lookup. No UI and no `ExtensionAPI`.
- `src/durable/`: the pi-durable engine: runs as durable tasks, the board (tasks and scratchpad of a conversation) and the subagent's state as documents. It imports only types from pi-durable; the host passes the module in.
- `roam/`: the package `pi-offload-roam`. It has its own version, changelog and dependencies. `src/engine/` is built and not in git.
- `src/extension/`: tools, commands, doctor, the scratchpad extension and the `watch` tool, using `ExtensionAPI`.
- `src/tui/`: the task browser, widget and renderers.
- `src/offload.ts`: wires everything together. `src/index.ts`: the public API.
- See `docs/architecture.md` for how a task flows through these.

## Rules

- Import pi packages from their package names (`@earendil-works/pi-coding-agent` and so on). They are peer dependencies; never move them into `dependencies`.
- Relative imports use the `.ts` extension; `tsc` rewrites them for `dist/`.
- Every call into pi from a timer or task event must survive a disposed session (see `safe()` in `src/offload.ts`).
- Tests use pi-ai's faux provider and need no network. Don't add tests that call real models; those belong in `test/live/`.
- `private` pi internals are read only in `src/sdk/compat.ts`.
- Code, comments and docs are in English. Update `CHANGELOG.md` and the docs with user-visible changes.
