# Architecture

`dark-factory-desktop` is the local application that connects a local instance of the Dark Factory
(`agent-eve`) with the remote issue boards. This document is **the plan the repository is built
to**; the baseline (`#2`), the Electron app shell & tray skeleton (`#3`), the configuration model &
OS keychain credentials (`#4`), the Factory runner contract (`#5`), the GitHub source adapter (`#6`),
the local state store (`#7`), the watcher core (`#8`), the Tray UI, notifications & manual
controls (`#9`), the test suite (`#10`), and the documentation, ADRs, and operator runbook (`#11`)
are implemented.

## The boundary

The app decides nothing. It notices what a human did and asks the Factory to act on it.

| dark-factory-desktop (this repo)                                                         | agent-eve (the brains)                                                                                                                                                                                 |
| :--------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| tray app, notifications, installer                                                       | `classifyPlanResponse` — approval allow-list, opt-in, fail-closed                                                                                                                                      |
| polling adapters (GitHub first; a `source` seam for Linear/Jira)                         | `decideDarkFactoryTrigger` — a comment is an answer, never a fresh run                                                                                                                                 |
| OS-keychain token, config, local state ("last handled comment id"), backoff              | the bot marker (`🤖 **Eve** (Dark Factory)`), `<!-- dark-factory:plan -->`, allowed users (`resolveTriggerAllowedUsers`), "only a `blocked` holder may be adopted", ledger idempotency on the reply id |
| calling the runner: `df:local-run -- --repo … --issue … [--resume --answer-file <file>]` | `classifyPlanResponse`, `runLocalRun`                                                                                                                                                                  |

## Components

| Component                                        | Issue | State                                                                                        |
| :----------------------------------------------- | :---- | :------------------------------------------------------------------------------------------- |
| App shell (tray/daemon, single instance)         | #3    | implemented ([ADR 0001](docs/adr/0001-electron-tray-app.md))                                 |
| Configuration + OS-keychain token                | #4    | implemented ([ADR 0002](docs/adr/0002-os-keychain-credentials-and-config-boundary.md))       |
| Factory contract — invoke the `agent-eve` runner | #5    | implemented ([ADR 0003](docs/adr/0003-subprocess-factory-contract-and-answer-file.md))       |
| GitHub source adapter                            | #6    | implemented                                                                                  |
| Local state store — idempotency on comment id    | #7    | implemented ([ADR 0004](docs/adr/0004-local-state-store-and-idempotency.md))                 |
| Watcher core — polling scheduler, backoff        | #8    | implemented                                                                                  |
| Tray UI + notifications                          | #9    | implemented                                                                                  |
| Test suite — fixtures, fake GitHub, end-to-end   | #10   | implemented ([ADR 0005](docs/adr/0005-local-http-fake-github-and-injected-spawn-testing.md)) |
| Documentation, ADRs, and operator runbook        | #11   | implemented ([runbook](docs/runbook.md), [ADRs](docs/adr/README.md))                         |
| Packaging & installer                            | #12   | planned                                                                                      |

## Event flow

```text
GitHub issue board
  │  (issue labelled `dark-factory`, human comment on `needs-answer`, …)
  ▼
source adapter (poll, ETag / `since`, bot & Eve filter)
  │  event { repo, issue, commentId, author, body, timestamp }
  ▼
watcher core + local state store (`dark-factory-desktop.state.json`)
  │  dedupe on comment id / start timestamp, busy-guard per repo#issue
  ▼
Factory contract (`shell: false`, per-reply 0600 `--answer-file`)
  │  df:local-run -- --repo … --issue … [--resume --answer-file <file>]
  ▼
agent-eve (classifies approval / revision, writes ledger, executes step)
  │  exit code + stdout/stderr
  ▼
redacted run logs + native OS notifications (`plan-ready` / `run-blocked` / `question` / `done`)
  │  user clicks notification (`https://`-only check)
  ▼
default browser opens the GitHub issue
```

## What is currently implemented

- `src/index.ts` — `APP_NAME`, `APP_VERSION`, `describeApp()`
- `src/cli.ts` — lightweight CLI identity check (`npm run dev`)
- `src/logger.ts` — redacting safe logger (`redactSecrets`, `createSafeLogger`)
- `src/config.ts` — configuration path resolution, strict validation, and loader (`resolveConfigPath`, `validateConfig`, `loadConfig`, `ConfigError`)
- `src/keychain.ts` — OS keychain wrapper via `@napi-rs/keyring` (`SecretStore`, `createKeyringSecretStore`)
- `src/github-auth.ts` — GitHub token verification against `GET /user` (`verifyGitHubToken`)
- `src/setup.ts` — injectable setup & verification flow (`runSetup`)
- `src/setup-cli.ts` — thin CLI entry point for `npm run setup` and `npm run setup -- --verify`
- `src/source.ts` — board-agnostic `IssueSource` interface, `SourceEvent` (`issue-labelled` and
  `comment-created`), and `PollResult` seam for GitHub/Linear/Jira adapters
- `src/github-source.ts` — `createGitHubSource` polling adapter (`since` + `If-None-Match` →
  `304`, PR/bot/Eve/plan filtering, atomic cursor commit on `403`/`429` rate-limit backoff)
- `src/state-store.ts` — local state store (`resolveStatePath`, `createStateStore`,
  `dispatchEventIdempotently`, `StateStoreError`)
- `src/watcher.ts` — watcher polling core (`computeNextPollDelayMs`, `createWatcher`,
  `Watcher`, `WatcherStatus`, `WatcherState`, `RateLimitStatus`)
- `src/factory-runner.ts` — local `agent-eve` runner adapter (`createFactoryRunner`,
  `validateAgentEvePath`, `buildFactoryArgs`, `resolveSpawnCommand`, `buildRunLogPath`, per-reply
  `0600` answer file, redacted run logs, per-`repo#issue` concurrency guard)
- `src/notifications.ts` — notification model (`NotificationKind`, `FactoryNotification`),
  `https://`-only URL safety (`buildIssueUrl`, `isSafeExternalIssueUrl`), run outcome
  classification (`classifyRunOutcome`), bounded deduplication (`createNotificationDispatcher`), and
  logs directory resolution (`resolveLogsDir`)
- `src/shell.ts` — Electron-free pure helpers (tray menu descriptors with watcher status, watched
  repos, pause/resume, run-now, open logs/config; `validateRunNowInput`; login-item options;
  `--smoke` / `--ui-test` / `--screenshot` flag parsing)
- `src/preload.cts` — minimal CommonJS preload (`dist/preload.cjs`) exposing `window.dfdApi` over
  Electron's `contextBridge` with `sandbox: true` and `contextIsolation: true`
- `src/main.ts` — Electron main process (single-instance lock, system tray, watcher lifecycle,
  native OS notifications, validated IPC handlers, Control Panel window, `--smoke` and `--ui-test`
  modes)
- `assets/tray-icon.png` — 32×32 PNG tray icon
- `assets/panel.html` & `assets/panel.js` — Control Panel window UI with strict Content Security
  Policy
- `scripts/smoke-electron.mjs` — Electron smoke test harness (`npm run smoke`)
- `scripts/ui-test-electron.mjs` — Electron Control Panel UI & IPC test harness (`npm run test:ui`)
- `tests/helpers/fake-github-server.ts` — local `127.0.0.1:0` fake GitHub HTTP server with `ETag` /
  `304`, `since` filtering, rate-limit headers, and `429` / `500` error injection
- `tests/helpers/fake-factory-spawn.ts` — reusable injected in-memory `spawn` harness capturing
  invoked args and live `--answer-file` contents
- `tests/fake-github-server.test.ts` — HTTP contract tests against the fake GitHub server and
  `tests/fixtures/github/` fixtures
- `tests/factory-contract.test.ts` — Factory runner contract tests (`start`, `resume`,
  `--answer-file`, exit codes, signal termination, cleanup)
- `tests/e2e.test.ts` — end-to-end integration tests wiring fake GitHub, source adapter, watcher,
  state store, Factory runner, and notifications

### Start at login

The **Start at login** tray checkbox uses Electron's `app.setLoginItemSettings` and
`app.getLoginItemSettings` on Windows and macOS. On unpackaged Windows launches (`npm start` /
`electron .`), `src/shell.ts` supplies `path: process.execPath` and `args: [app.getAppPath()]` so
Windows launches this app rather than bare `electron.exe` (full packaged registration comes with
the installer in `#12`). On Linux, Electron's login-item API is a no-op, so the menu item is
disabled.

### Factory runner contract

`src/factory-runner.ts` spawns `config.factoryCommand` (default `npm run df:local-run --`) in
`config.agentEvePath` without a shell (`shell: false`, with `resolveSpawnCommand` resolving
`npm` / `npm.cmd` on Windows to `node.exe` on `PATH` — or `process.execPath` with
`ELECTRON_RUN_AS_NODE=1` when running inside Electron — plus `npm-cli.js`) and emits only the CLI
flags accepted by `agent-eve`:

- **Start:** `--repo <owner>/<repo> --issue <n> [--workspace-root <path>] [--allow-remote-store]`
- **Resume:** same flags plus `--resume` and `--answer-file <path>` (written per reply with `0600`
  permissions inside a dedicated temp directory and deleted in `finally`; reply text is never
  passed on argv).

`agent-eve`'s `scripts/dark-factory-local-run.ts` enforces a strict CLI argument allow-list
(exiting with code `2` on unknown flags) and loads `agent-eve`'s own `.env.local` for local
file-based vs. sandbox/hosted store configuration, so the desktop shell never duplicates those
store or sandbox settings. Note: `dark-factory-desktop` passes `--answer-file <path>` cleanly per
the contract; the one-line passthrough in `agent-eve`'s `scripts/dark-factory-local-run.ts` to
forward `--answer-file` to the underlying runner is a known gap tracked separately in the epic.

### Source adapter

`src/source.ts` defines the board-agnostic `IssueSource` seam (`SourceEvent` union of
`issue-labelled` and `comment-created`, `PollResult`, and `IssueSource.poll(repo)`), allowing
GitHub, Linear, Jira, or ADO adapters to plug in without changing the watcher or runner.

`src/github-source.ts` implements `createGitHubSource` on top of that seam:

- **Conditional polling:** tracks per-repo `since` timestamps, `seenAtSince` inclusive-boundary
  keys, and `ETag` values (`If-None-Match` → `304 Not Modified`), and skips polling
  `/issues/comments` altogether whenever no watched issue is currently parked with `needs-answer`.
- **Single-page scope (`#6`):** polls a single page (`per_page=100`) per endpoint; pagination via
  `Link: rel="next"` for busy repos with >100 open issues is deferred to a future issue, and
  cross-restart idempotency lives in `#7`.
- **Bot & self-traffic filtering:** ignores pull requests returned by `/issues`, bot accounts
  (`type === 'Bot'` or `*[bot]`), Eve comments prefixed with `🤖 **Eve** (Dark Factory)`, and
  plan comments containing `<!-- dark-factory:plan -->`.
- **Atomic cursor & backoff handling:** detects `403`/`429` rate limits via `Retry-After` and
  `X-RateLimit-Reset` / `X-RateLimit-Remaining`, returning `{ events: [], rateLimited: true, retryAfterMs }`
  without advancing `since`, `seenAtSince`, `ETag`, or the parked-issue set so no event is dropped
  across backoff.

### Local state store

`src/state-store.ts` persists per-`repo#issue` event state (`lastHandledCommentId`, bounded
`handledCommentIds`, and `lastHandledStartTimestamp`) in `dark-factory-desktop.state.json` under
the OS app-data directory (overridable via `statePath` or `DFD_STATE_PATH`):

- **Atomic persistence:** updates write to a sibling temp file, `fsync`, and rename atomically
  (`0600` permissions on POSIX) so crashes never leave a half-written state file.
- **Corrupt-file refusal:** unreadable, invalid JSON, wrong-version, or malformed state files raise
  `StateStoreError` instead of silently resetting state.
- **Mark-on-invoke idempotency:** `dispatchEventIdempotently` checks `hasHandled` and calls
  `markHandled` before invoking the runner, preventing duplicate local spawns while keeping
  `agent-eve`'s ledger as the authoritative backstop.
- **Startup path logging:** the resolved state store path is logged on store creation and at main
  process startup.

On-disk v1 schema (`dark-factory-desktop.state.json`):

```json
{
  "version": 1,
  "issues": {
    "owner/repo#42": {
      "lastHandledCommentId": "1002",
      "handledCommentIds": ["1001", "1002"],
      "lastHandledStartTimestamp": "2026-04-01T12:00:00.000Z",
      "updatedAt": "2026-04-01T12:05:00.000Z"
    }
  }
}
```

### Watcher core

`src/watcher.ts` drives the polling loop across configured repositories and dispatches events to
`FactoryRunner`:

- **Recursive `setTimeout` scheduling:** uses recursive `setTimeout` plus an in-flight `polling`
  guard so polls never overlap even when a cycle exceeds the configured interval (default 30 s).
- **Exponential backoff & rate-limit delay:** `computeNextPollDelayMs` backs off exponentially on
  5xx/network errors (capped and reset to the base interval on a clean poll) and honors
  `Retry-After` delays from rate-limited `PollResult` responses while surfacing rate-limit status.
- **Offline resilience:** catches all poll errors without crashing, records a redacted `lastError`,
  and automatically resumes normal polling and clears `lastError` when connectivity returns.
- **Busy-aware idempotent, non-blocking dispatch:** checks `store.hasHandled(event)` and
  `runner.isRunning(event.repo, event.issue)` before calling `dispatchEventIdempotently` so a busy
  runner never marks an unhandled event as handled, and launches `runner.run(...)` without blocking
  subsequent polls.
- **Electron tray & Settings wiring:** `src/main.ts` preserves `app.requestSingleInstanceLock()`,
  wires `createWatcher` on startup (skipped in `--smoke` mode, falling back gracefully when not
  configured), syncs `WatcherStatus` into the tray menu/tooltip and Control Panel via
  `src/shell.ts`, wires **Pause watching** / **Resume watching** to `pause()` / `resume()`, and
  calls `stop()` on `before-quit`.

### Tray UI & notifications

- **Notification pipeline (`src/notifications.ts`):** formats and deduplicates notifications for
  `plan-ready`, `run-blocked`, `question`, and `done` (emitted from both `src/github-source.ts` and
  `src/watcher.ts` via `classifyRunOutcome`), validates every click target with
  `isSafeExternalIssueUrl` (`https://`-only) before calling `shell.openExternal`, and resolves the
  logs directory via `resolveLogsDir` (`DFD_LOGS_DIR` or OS app-data `logs`).
- **Isolated Control Panel & IPC (`src/preload.cts`, `assets/panel.html`, `assets/panel.js`):**
  runs with `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, and a strict
  Content Security Policy. `src/main.ts` verifies the IPC sender (`assertControlPanelSender`) and
  validates all payloads (`validateRunNowInput`, `isSafeExternalIssueUrl`) on every channel
  (`dfd:get-snapshot`, `dfd:toggle-pause`, `dfd:run-now`, `dfd:open-logs`, `dfd:open-config`,
  `dfd:open-issue-url`).
- **Automated UI verification (`npm run test:ui`):** `scripts/ui-test-electron.mjs` launches
  Electron in offline `--ui-test` mode with deterministic fixtures, asserts the rendered Control
  Panel DOM, exercises pause/resume and Run Now through the real IPC bridge, and supports
  `--screenshot=<path>` via `webContents.capturePage()`.

### Test suite

- **Fake GitHub HTTP server (`tests/helpers/fake-github-server.ts`):** zero-dependency `node:http`
  server on `127.0.0.1:0` serving `tests/fixtures/github/` JSON fixtures (label, parked, human/bot
  comments, `403`, `429`, `500`) with `ETag`/`304`, `since`, and rate-limit headers, verified in
  `tests/fake-github-server.test.ts`.
- **Injected `spawn` harness (`tests/helpers/fake-factory-spawn.ts`):** in-memory `spawn` double
  that records exact `command`/`args`/`cwd`/`env` and reads live `--answer-file` contents before
  closing, verified in `tests/factory-contract.test.ts`.
- **End-to-end suite (`tests/e2e.test.ts`):** runs real watcher ticks against the fake GitHub
  server, local state store, Factory runner, and notification dispatcher for label → `start`,
  comment → `resume`, restart idempotency, `429`/`500` recovery, and manual `runNowForIssue`.
- **Mirror guard & CI coverage gate:** `tests/index.test.ts` enforces a 1:1 `src/<module>.ts` ↔
  `tests/<module>.test.ts` mirror, and `vitest.config.ts` enforces `85%`
  statements/functions/lines and `80%` branches unconditionally via `npm run test:coverage` in
  `.github/workflows/ci.yml`.
