# Contributing

Thanks for helping. Bug reports, ideas and pull requests are all welcome.

## Setup

```bash
git clone https://github.com/JohnnyTheTank/pi-offload
cd pi-offload
npm install
npm run check
```

You need Node 22.19 or later and git. The tests use pi-ai's faux provider, temporary git repositories and a tiny MCP server, so they need no API keys and no network.

## Scripts

| Script                    | What it does                                                                                                                                                |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run check`           | lint, typecheck, tests with coverage (what CI runs)                                                                                                         |
| `npm test`                | tests only; `npm run test:watch` to keep them running                                                                                                       |
| `npm run lint`            | Biome lint and format check; `npm run format` fixes what it can                                                                                             |
| `npm run build`           | compiles `src/` to `dist/`                                                                                                                                  |
| `npm run check:package`   | build, publint and `npm pack --dry-run`                                                                                                                     |
| `npm run build:roam`      | builds the durable engine into the Pi Roam plugin (`roam/`); see [AGENTS.md](AGENTS.md) for the checks there                                                |
| `npm run schema`          | regenerates `schema/offload.schema.json` after config changes                                                                                               |
| `npm run screenshots`     | re-renders the README images from the real task browser                                                                                                     |
| `npm run test:live`       | the demo scenario against real models; needs keys in `.env`, costs money                                                                                    |
| `npm run test:live:audit` | latencies and cost of two use cases against real models: `-- case1` (the user keeps changing requirements) or `-- case2` (a task watches a log and reports) |
| `npm run demo:sdk`        | the SDK demo host; see [demo/README.md](demo/README.md)                                                                                                     |
| `npm run demo:tui`        | pi with the extension loaded, in the playground                                                                                                             |
| `npm run demo:video`      | records the README's animation from the real TUI, without a key; see [demo/README.md](demo/README.md#the-readmes-recording)                                 |
| `npm run demo:web`        | the web demo (`demo:web:mock` without API calls); needs `demo/web` deps                                                                                     |

## Working on the code

- [docs/architecture.md](docs/architecture.md) explains the layout. `src/core` must not import any pi package; `src/sdk` must stay free of UI and `ExtensionAPI` code. A change in `src/core` reaches both engines.
- Add a test with every behaviour change. The extension and capability tests in `test/` show how to drive a real pi session with the faux provider.
- Keep `src/core` coverage above the thresholds in `vitest.config.ts`.
- Code, comments and docs are in English. Write docs in plain, short sentences.
- Add a line to `CHANGELOG.md` under "Unreleased" for anything a user would notice.

## Pull requests

1. Fork, create a branch, make your change.
2. Run `npm run check`.
3. Open the pull request and describe what changed and why. Link the issue if there is one.

CI runs the checks on Linux (Node 22 and 24) and macOS, against the pi version in the lockfile, the oldest supported one and the latest release.

## Releases

Maintainers only. [docs/releasing.md](docs/releasing.md) has the steps.
