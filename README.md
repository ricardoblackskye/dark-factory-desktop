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

**In progress** — the repository baseline (#2), the Electron app shell & tray skeleton (#3), the
configuration model & OS keychain credentials (#4), the Factory runner contract (#5), the GitHub
source adapter (#6), the local state store (#7), the watcher core (#8), the Tray UI, notifications
& manual controls (#9), the test suite, fake GitHub HTTP server, contract & E2E tests, and CI
coverage gate (#10), and the documentation, ADRs, and operator runbook (#11) are in place.
Remaining components are tracked in epic
[#1](https://github.com/ricardoblackskye/dark-factory-desktop/issues/1).

## Requirements

- Node.js 24 or newer
- npm 11 or newer

## Quick start

Create `dark-factory-desktop.config.json` per
[Configuration & credentials](#configuration--credentials), then install, configure your GitHub
token, build, and launch in one command:

```sh
npm install && npm run setup && npm run build && npm start
```

On Windows PowerShell 5.1:

<!-- cspell:ignore LASTEXITCODE -->

```powershell
npm install; if ($LASTEXITCODE -eq 0) { npm run setup }; if ($LASTEXITCODE -eq 0) { npm run build }; if ($LASTEXITCODE -eq 0) { npm start }
```

![Dark Factory Desktop Control Panel](docs/screenshots/control-panel.png)

Useful developer commands:

```sh
npm run dev      # print the CLI identity check
npm test         # unit, contract, and end-to-end tests
npm run smoke    # build and run the Electron headless smoke test
```

## Scripts

| Script                  | What it does                                                                                       |
| :---------------------- | :------------------------------------------------------------------------------------------------- |
| `npm run dev`           | run the CLI identity check (`tsx src/cli.ts`)                                                      |
| `npm run setup`         | verify and store the GitHub token in the OS keychain; pass `-- --verify` to check the stored token |
| `npm run build`         | compile `src/` to `dist/`                                                                          |
| `npm start`             | launch the compiled Electron tray app (`electron .`)                                               |
| `npm run smoke`         | build and run the Electron headless smoke test                                                     |
| `npm run test:ui`       | build and run the Electron Control Panel UI & IPC test                                             |
| `npm test`              | run the Vitest unit, contract, and end-to-end suite                                                |
| `npm run test:coverage` | run the Vitest suite with v8 coverage and enforced thresholds                                      |
| `npm run lint`          | ESLint                                                                                             |
| `npm run typecheck`     | `tsc --noEmit`                                                                                     |
| `npm run format`        | Prettier write                                                                                     |
| `npm run format:check`  | Prettier check                                                                                     |
| `npm run cspell`        | spell check the tracked files                                                                      |

## Configuration & credentials

### Configuration file (`dark-factory-desktop.config.json`)

By default, `dark-factory-desktop` reads `dark-factory-desktop.config.json` from your OS
app-config directory (or from `DFD_CONFIG_PATH` when set):

- **Windows:** `%APPDATA%\dark-factory-desktop\dark-factory-desktop.config.json`
- **macOS:** `~/Library/Application Support/dark-factory-desktop/dark-factory-desktop.config.json`
- **Linux:** `$XDG_CONFIG_HOME/dark-factory-desktop/dark-factory-desktop.config.json` (falls back
  to `~/.config/dark-factory-desktop/dark-factory-desktop.config.json`)

The five core fields are required and strictly validated, and three optional fields are supported
(existing 5-field configs remain valid):

```json
{
  "watchedRepos": ["owner/repo"],
  "agentEvePath": "/path/to/agent-eve",
  "allowedUsers": ["your-github-login"],
  "pollIntervalSeconds": 30,
  "factoryCommand": ["npm", "run", "df:local-run", "--"],
  "workspaceRoot": "/path/to/workspaces",
  "allowRemoteStore": false,
  "statePath": "/path/to/dark-factory-desktop.state.json"
}
```

- `watchedRepos`: non-empty array of `owner/repo` identifiers (case-insensitive duplicates rejected).
- `agentEvePath`: non-empty path to the local `agent-eve` checkout.
- `allowedUsers`: non-empty array of GitHub usernames allowed to trigger runs.
- `pollIntervalSeconds`: integer between `5` and `3600` seconds.
- `factoryCommand`: non-empty `string[]` argv array used to invoke the local Factory runner.
- `workspaceRoot` _(optional)_: non-empty path forwarded as `--workspace-root <path>`.
- `allowRemoteStore` _(optional)_: boolean; when `true`, forwards `--allow-remote-store`.
- `statePath` _(optional)_: non-empty path overriding the default `dark-factory-desktop.state.json`
  location.

Plaintext token or secret keys (such as `githubToken`, `token`, `pat`, or `secret`) in
`dark-factory-desktop.config.json` are explicitly refused.

### GitHub credentials (OS keychain)

The GitHub personal access token is stored exclusively in the OS keychain via `@napi-rs/keyring`
(Windows Credential Manager, macOS Keychain, or Linux Secret Service) — never in plaintext config
files or logs:

```sh
npm run setup              # interactive masked prompt (or reads DFD_GITHUB_TOKEN)
npm run setup -- --verify  # verify the token currently stored in the OS keychain
```

`npm run setup` verifies the token against `GET https://api.github.com/user` before saving it and
logs only the authenticated GitHub login.

## GitHub source adapter

`src/source.ts` defines the board-agnostic `IssueSource` interface (`poll(repo)` returning
`PollResult`), and `src/github-source.ts` implements `createGitHubSource`:

- **Events:** emits `issue-labelled` for open issues carrying `dark-factory` (and not parked with
  `needs-answer`), and `comment-created` only for comments on parked `needs-answer` issues.
- **Conditional requests:** sends `since` and `If-None-Match` headers (`304 Not Modified` produces no
  events) and skips `/issues/comments` completely when no issue is parked.
- **Filtering:** drops pull requests, bot authors (`type === 'Bot'`, `*[bot]`), Eve replies
  (`🤖 **Eve** (Dark Factory)`), and plan comments (`<!-- dark-factory:plan -->`).
- **Rate-limit backoff:** recognizes `403`/`429` responses via `Retry-After` / `X-RateLimit-Reset`
  and returns `{ events: [], rateLimited: true, retryAfterMs }` without advancing cursors so no
  events are lost.

## Factory runner

`src/factory-runner.ts` validates `agentEvePath` and spawns `factoryCommand` in `agentEvePath`
(without a shell) for **start** and **resume** runs:

- **Flags:** `--repo <owner>/<repo> --issue <n>`, plus `--resume` and `--answer-file <path>` for
  resume runs, and optional `--workspace-root <path>` / `--allow-remote-store` from config or the
  run request.
- **Per-reply answer file:** human replies are written to a dedicated per-reply `0600` file and
  removed after the run completes — reply text is never passed on argv.
- **Redacted run logs:** combined stdout/stderr is redacted and written to
  `logs/<owner>/<repo>/<issue>-<timestamp>.log` with the recorded exit code.
- **Per-ticket concurrency:** at most one active run per `repo#issue` is allowed at a time;
  concurrent events for the same `repo#issue` are refused immediately with `busy`.
- **Store & sandbox settings:** local file-based vs. sandbox/hosted store configuration remains in
  `agent-eve`'s `.env.local` (never duplicated in `dark-factory-desktop` config).

## Local state store

`src/state-store.ts` persists handled events locally so restarts or re-delivered replies never
invoke the Factory runner twice:

- **Default paths & overrides:** stored as `dark-factory-desktop.state.json` in the OS app-data
  directory (`%APPDATA%\dark-factory-desktop\dark-factory-desktop.state.json` on Windows,
  `~/Library/Application Support/dark-factory-desktop/dark-factory-desktop.state.json` on macOS,
  `$XDG_DATA_HOME/dark-factory-desktop/dark-factory-desktop.state.json` or
  `~/.local/share/dark-factory-desktop/dark-factory-desktop.state.json` on Linux), overridable via
  `statePath` in config or `DFD_STATE_PATH`.
- **Per-issue persistence:** keyed by `repo#issue`, recording `lastHandledCommentId`, a bounded
  `handledCommentIds` history (up to 200 recent comment IDs), and `lastHandledStartTimestamp` for
  `issue-labelled` runs.
- **Atomic writes & corrupt-file refusal:** writes go to a temp file, `fsync`, and rename
  atomically (`0600` on POSIX). Missing files initialize cleanly, while unreadable, invalid JSON, or
  malformed state files throw `StateStoreError` instead of silently resetting.
- **Mark-on-invoke & startup logging:** `dispatchEventIdempotently` records the event before
  invoking the runner (`agent-eve`'s ledger remains the backstop), and the resolved state path is
  logged at startup.

## Watcher core

`src/watcher.ts` runs the background polling loop that connects `IssueSource` events to the local
state store and `FactoryRunner`:

- **Non-overlapping polling:** schedules polls via recursive `setTimeout` with an in-flight guard
  (configurable interval, default 30 s) so polls never overlap even if a cycle runs long.
- **Backoff & rate limits:** applies exponential backoff on 5xx and network errors (resetting on a
  clean poll) and honors rate-limit `Retry-After` delays without inflating error counts.
- **Offline resilience:** catches network/poll failures without crashing, surfaces a redacted error
  status, and recovers automatically when the network returns.
- **Busy-aware idempotent dispatch & lifecycle:** checks the state store and `FactoryRunner` busy
  state before dispatching non-blocking runs, and exposes `pause()`, `resume()`, and `stop()`.
- **Single-instance & tray/Settings status:** `src/main.ts` enforces a single instance via
  `app.requestSingleInstanceLock()` and wires watcher status (state, last poll, last error, rate
  limit) and the **Pause watching** / **Resume watching** toggle into the tray menu, tooltip, and
  Settings window via `src/shell.ts`.

## Tray UI, notifications & manual controls

`dark-factory-desktop` exposes live status, manual actions, and native OS notifications directly
from the system tray and Control Panel window:

- **Tray menu status & manual controls:** shows `Status`, `Last poll`, `Watched repos`,
  `Rate limit`, and `Last error`, alongside `Pause watching` / `Resume watching`, `Run now…`
  (focuses the Control Panel's Run Now form), `Open logs`, `Open config`, `Start at login`,
  `Settings…`, and `Quit`.
- **Native OS notifications:** fires desktop notifications for all four Factory outcomes —
  **plan ready / awaiting approval**, **run blocked**, **a question**, and **done**. Clicking a
  notification validates the GitHub issue URL (`https://`-only) and opens the issue in your default
  browser.

## Environment variables

See [`.env.example`](.env.example).

| Variable           | Description                                                                                                           |
| :----------------- | :-------------------------------------------------------------------------------------------------------------------- |
| `DFD_CONFIG_PATH`  | Optional override for the path to `dark-factory-desktop.config.json` (defaults to the OS app-config directory).       |
| `DFD_STATE_PATH`   | Optional override for the path to `dark-factory-desktop.state.json` (defaults to the OS app-data directory).          |
| `DFD_LOGS_DIR`     | Optional override for the Factory run logs directory (defaults to the OS app-data `logs` directory).                  |
| `DFD_GITHUB_TOKEN` | Optional GitHub PAT for non-interactive `npm run setup` (verified against `GET /user` and stored in the OS keychain). |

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
assets/               tray icon and Control Panel UI
docs/                 architecture decisions (ADRs), runbook, and screenshots
scripts/              Electron smoke & UI tests and PR reviewer
src/                  application code
tests/                Vitest unit, contract, and end-to-end tests (plus fixtures and fake servers)
```

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) — the boundary with `agent-eve`, the components, the event flow
- [TESTING.md](TESTING.md) — how to run the tests
- [docs/runbook.md](docs/runbook.md) — operator setup, OS paths, and troubleshooting playbooks
- [docs/adr/README.md](docs/adr/README.md) — the decision records and the template
- [releasenotes.md](releasenotes.md) — release notes

## The boundary

This application is a thin shell. The rules live in `agent-eve` — the approval wording, the trigger
decision, the bot filter, the allowed-users check, the claim rule and the ledger. See
[ARCHITECTURE.md](ARCHITECTURE.md#the-boundary).
