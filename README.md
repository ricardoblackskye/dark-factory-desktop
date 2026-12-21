# dark-factory-desktop

Local application that connects a local instance of the **Dark Factory** (`agent-eve`) with the
remote issue boards.

The app listens to the boards and, when a human acts on a ticket, runs the next step of the local
Factory for that ticket:

- an issue labelled **`dark-factory`** → start the planning workflow;
- a reply on a parked plan (`needs-answer`) → approve (resume) or revise (feedback);
- an answer to a parked question → resume.

The deployed webhook path remains the "no local process" option; this application is the local
alternative — no manual CLI re-run and no inbound tunnel.

## Status

**In progress** — the repository baseline (#2) and the Electron app shell & tray skeleton (#3) are
in place. The watcher and remaining components are tracked in epic
[#1](https://github.com/ricardoblackskye/dark-factory-desktop/issues/1).

## Requirements

- Node.js 24 or newer
- npm 11 or newer

## Quick start

```sh
npm install
npm run build    # compile src/ to dist/
npm start        # launch the Electron tray app
npm run dev      # print the CLI identity check
npm test         # unit tests
npm run smoke    # build and run the Electron headless smoke test
```

## Scripts

| Script                  | What it does                                         |
| :---------------------- | :--------------------------------------------------- |
| `npm run dev`           | run the CLI identity check (`tsx src/cli.ts`)        |
| `npm run build`         | compile `src/` to `dist/`                            |
| `npm start`             | launch the compiled Electron tray app (`electron .`) |
| `npm run smoke`         | build and run the Electron headless smoke test       |
| `npm test`              | run the Vitest suite                                 |
| `npm run test:coverage` | run the suite with coverage                          |
| `npm run lint`          | ESLint                                               |
| `npm run typecheck`     | `tsc --noEmit`                                       |
| `npm run format`        | Prettier write                                       |
| `npm run format:check`  | Prettier check                                       |
| `npm run cspell`        | spell check the tracked files                        |

## Start at login

The tray menu includes a **Start at login** checkbox backed by Electron's
`app.setLoginItemSettings` and `app.getLoginItemSettings`:

- **Windows and macOS:** supported and persisted via the OS login-item API. On unpackaged Windows
  development launches (`npm start` / `electron .`), the app passes `path: process.execPath` and
  `args: [app.getAppPath()]` so Windows launches this app rather than bare `electron.exe`; full
  packaged login-item registration lands with the installer in `#12`.
- **Linux:** Electron's login-item API is a no-op on Linux, so the **Start at login** menu item is
  disabled.

## Repository layout

```text
.github/workflows/    CI, MegaLinter, PR reviewer
.husky/pre-commit     lint + typecheck on every commit
.hermes/plans/        one plan per issue (YYYY-MM-DD_HHMM-<slug>.md)
assets/               tray icon
docs/                 architecture, testing, ADRs
scripts/              Electron smoke test and PR reviewer
src/                  application code
tests/                Vitest unit tests
```

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) — the boundary with `agent-eve`, the components, the event flow
- [TESTING.md](TESTING.md) — how to run the tests
- [docs/adr/README.md](docs/adr/README.md) — the decision records and the template
- [releasenotes.md](releasenotes.md) — release notes

## The boundary

This application is a thin shell. The rules live in `agent-eve` — the approval wording, the trigger
decision, the bot filter, the allowed-users check, the claim rule and the ledger. See
[ARCHITECTURE.md](ARCHITECTURE.md#the-boundary).
