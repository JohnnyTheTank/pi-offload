# Notes for coding agents

pi-offload is a pi extension (TypeScript, ESM, Node 22.19+). It runs background subagents as in-process pi SDK sessions.

## Commands

- `npm run check`: Biome, tsc and vitest with coverage. Run it before you finish.
- `npm test -- test/<file>.test.ts`: one test file.
- `npm run format`: fix formatting.
- `npm run schema`: after you change `ConfigSchema` in `src/core/config.ts`.

## Layout

- `src/core/`: no UI and no `ExtensionAPI`. The task manager, subagent sessions, agents, config, worktrees, store, scratchpad, watch.
- `src/extension/`: tools, commands, doctor, the scratchpad extension and the `watch` tool, using `ExtensionAPI`.
- `src/tui/`: the task browser, widget and renderers.
- `src/offload.ts`: wires everything together. `src/index.ts`: the public API.
- See `docs/architecture.md` for how a task flows through these.

## Rules

- Import pi packages from their package names (`@earendil-works/pi-coding-agent` and so on). They are peer dependencies; never move them into `dependencies`.
- Relative imports use the `.ts` extension; `tsc` rewrites them for `dist/`.
- Every call into pi from a timer or task event must survive a disposed session (see `safe()` in `src/offload.ts`).
- Tests use pi-ai's faux provider and need no network. Don't add tests that call real models; those belong in `test/live/`.
- `private` pi internals are read only in `src/core/compat.ts`.
- Code, comments and docs are in English. Update `CHANGELOG.md` and the docs with user-visible changes.
