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

**Early** — the repository is at the baseline: tooling, tests, CI and docs. The application shell
and the watcher are tracked in the epic
[#1](https://github.com/ricardoblackskye/dark-factory-desktop/issues/1).

## Requirements

- Node.js 24 or newer
- npm 11 or newer

## Quick start

```sh
npm install
npm run dev      # prints the application identity (baseline)
npm test         # unit tests
```

## Scripts

| Script                  | What it does                               |
| :---------------------- | :----------------------------------------- |
| `npm run dev`           | run the CLI entry point (`tsx src/cli.ts`) |
| `npm run build`         | compile `src/` to `dist/`                  |
| `npm start`             | run the compiled `dist/cli.js`             |
| `npm test`              | run the Vitest suite                       |
| `npm run test:coverage` | run the suite with coverage                |
| `npm run lint`          | ESLint                                     |
| `npm run typecheck`     | `tsc --noEmit`                             |
| `npm run format`        | Prettier write                             |
| `npm run format:check`  | Prettier check                             |
| `npm run cspell`        | spell check the tracked files              |

## Repository layout

```text
.github/workflows/    CI, MegaLinter, PR reviewer
.husky/pre-commit     lint + typecheck on every commit
.hermes/plans/        one plan per issue (YYYY-MM-DD_HHMM-<slug>.md)
docs/                 architecture, testing, ADRs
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
