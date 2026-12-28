# #9 — Tray UI, notifications and manual controls

- **Issue:** ricardoblackskye/dark-factory-desktop#9 (parent epic #1)
- **Branch:** `feat/9-tray-ui-notifications`
- **Date:** 2026-12-28
- **Status:** plan — awaiting review

## Goal

Make the app visible and controllable without reading a log: expose full status (including watched
repos) and manual controls (`pause/resume`, `"Run now…"` for an issue, `Open logs`, `Open config`,
`Quit`) from the tray and Control Panel window, fire native OS notifications for all four Factory
outcomes (`plan ready / awaiting approval`, `run blocked`, `a question`, `done`) where clicking
opens the GitHub issue in the browser, and add an automated Electron UI test plus a real Control
Panel screenshot for the docs.

## Design decisions

- **Tray menu & manual controls (AC1):** Extend `buildTrayMenuDescriptors` and
  `formatWatcherStatusLines` in `src/shell.ts` to include a `Watched repos:` summary (up to 3
  repos, collapsing overflow as `(+N more)`), `Pause watching` / `Resume watching`, `Run now…`
  (opens/focuses the Control Panel with the Run Now form focused), `Open logs`
  (`shell.openPath(resolveLogsDir())`, creating the directory if missing), `Open config`
  (`shell.openPath(configPath)` or its parent directory if the config file does not exist yet),
  `Start at login`, `Settings…`, and `Quit`. Add `resolveLogsDir()` in `src/notifications.ts` (or
  shared path helper) defaulting to OS app-data `dark-factory-desktop/logs` (overridable via
  `DFD_LOGS_DIR`) and pass it to `createFactoryRunner` in `src/main.ts` so `Open logs` always opens
  a predictable, writable directory.
- **Control Panel window & sandboxed IPC (`src/preload.cts` -> `dist/preload.cjs`):** Upgrade the
  Settings window into a clean, dark/light-aware Control Panel rendered by `src/shell.ts` with a
  strict Content Security Policy and a minimal CommonJS preload (`src/preload.cts`, compiled by
  adding `"src/**/*.cts"` to `tsconfig.json` and `tsconfig.build.json`, keeping
  `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`). Expose `window.dfdApi`
  (`getSnapshot`, `togglePause`, `runNow`, `openLogs`, `openConfig`, `openIssueUrl`,
  `onStateUpdated`) with strict main-process validation on every IPC channel.
- **Notification model, 4 lifecycle events & browser click (AC2, AC3):** Add Electron-free
  `src/notifications.ts` exporting `NotificationKind` (`'plan-ready' | 'run-blocked' | 'question' |
'done'`), `FactoryNotification`, `buildIssueUrl`, `isSafeExternalIssueUrl` (strictly enforcing
  `https://`, rejecting `javascript:`, `file:`, etc.), `classifyRunOutcome`, `formatNotification`,
  and `createNotificationDispatcher` (bounded `dedupeKey` deduplication + safe error isolation).
  Emit signals from both:
  1. `src/github-source.ts`: optional `PollResult.notifications?: SourceNotification[]` on
     `src/source.ts` (100% backward-compatible) for Eve plan comments (`<!-- dark-factory:plan -->`
     → `plan-ready`), Eve comments without the plan marker on parked issues (`question`), and
     `dark-factory` issues carrying a `blocked` / `dark-factory-blocked` label (`run-blocked`) —
     without ever emitting a runner-triggering `SourceEvent`.
  2. `src/watcher.ts`: forward source notifications and classify completed/failed `FactoryRunner`
     runs via `classifyRunOutcome` (reading a bounded tail of `result.logPath` safely when
     `result.ok` is true) to emit `plan-ready`, `question`, `run-blocked`, or `done`. Add
     `onNotification(listener)` and `runNowForIssue({ repo, issue, mode?, replyBody? })` on
     `Watcher` so manual tray runs respect busy-runner guards and fire completion notifications.
     In `src/main.ts`, wire Electron's `new Notification({ title, body })` (guarded by
     `Notification.isSupported()`) with `notification.on('click', () => void
shell.openExternal(safeUrl))`.
- **Automated Electron UI test & docs screenshot (AC4):** Add `scripts/ui-test-electron.mjs`
  (`npm run test:ui`, also run in CI's `electron-smoke` job) launching Electron in offline
  `--ui-test` mode with deterministic fixture data (no OS keychain or network calls), opening the
  Control Panel, verifying rendered status/watched repos/buttons/Run Now form, exercising
  Pause/Resume and Run Now submission through the real DOM & IPC bridge, and supporting
  `--screenshot=docs/screenshots/control-panel.png` via `webContents.capturePage()` to generate the
  committed docs screenshot embedded in `README.md`.

## What will be added

| Thing                   | Shape                                                                                                                                                                                                       | Where               |
| :---------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------ |
| Notifications & logs    | `src/notifications.ts` — `NotificationKind`, `FactoryNotification`, `buildIssueUrl`, `isSafeExternalIssueUrl`, `classifyRunOutcome`, `formatNotification`, `createNotificationDispatcher`, `resolveLogsDir` | `src/`              |
| Source/Watcher signals  | `src/source.ts` (`SourceNotification`), `src/github-source.ts` (bot/blocked notification emission), `src/watcher.ts` (`onNotification`, `runNowForIssue`, run outcome notifications)                        | `src/`              |
| Tray & Control Panel UI | `src/shell.ts` — `watchedRepos` & `recentNotifications` in `WatcherStatusSummary`, `run-now`/`open-logs`/`open-config` tray descriptors, Control Panel HTML                                                 | `src/`              |
| Sandboxed preload & IPC | `src/preload.cts` (`dist/preload.cjs`), `tsconfig.json` & `tsconfig.build.json` (`src/**/*.cts`), `src/main.ts` (IPC handlers, native notifications, `--ui-test` mode)                                      | `src/`, root        |
| UI test, screenshot, CI | `scripts/ui-test-electron.mjs`, `docs/screenshots/control-panel.png`, `package.json` (`test:ui`), `.github/workflows/ci.yml`, `.env.example` (`DFD_LOGS_DIR`), docs                                         | `scripts/`, `docs/` |
| Unit tests (TDD)        | `tests/notifications.test.ts` + extensions in `tests/github-source.test.ts`, `tests/watcher.test.ts`, `tests/shell.test.ts`                                                                                 | `tests/`            |

## Tasks

1. **T1 — Notifications, URL safety & logs directory (`src/notifications.ts` +
   `tests/notifications.test.ts`, TDD: RED → GREEN).** Implement `NotificationKind`,
   `FactoryNotification`, `buildIssueUrl`, `isSafeExternalIssueUrl`, `classifyRunOutcome`,
   `formatNotification`, `createNotificationDispatcher` (with bounded deduplication and safe click
   URL validation), and `resolveLogsDir` (`DFD_LOGS_DIR` + OS app-data defaults). (AC1, AC2, AC3)
2. **T2 — Source/Watcher notification signals & manual `runNowForIssue` (`src/source.ts`,
   `src/github-source.ts`, `src/watcher.ts` + unit tests, TDD: RED → GREEN).** Add optional
   `SourceNotification` on `PollResult`, emit `plan-ready` / `question` / `run-blocked` from
   `createGitHubSource` (without triggering `SourceEvent`), wire `onNotification` + run completion
   classification + `runNowForIssue` in `createWatcher`. (AC1, AC2, AC3)
3. **T3 — Tray menu & Control Panel HTML helpers (`src/shell.ts` + `tests/shell.test.ts`, TDD:
   RED → GREEN).** Add `watchedRepos` and `recentNotifications` to `WatcherStatusSummary`, add
   `run-now`, `open-logs`, and `open-config` tray descriptors, and build the Control Panel HTML
   renderer (status, watched repos, Pause/Resume button, Run Now form, Open logs/config buttons,
   recent notifications list, full `escapeHtml` + strict CSP). (AC1, AC2, AC4)
4. **T4 — Sandboxed preload, IPC, native notifications & main wiring (`src/preload.cts`,
   `src/main.ts`, `tsconfig.json`, `tsconfig.build.json`).** Add `"src/**/*.cts"` to TypeScript
   configs, implement `src/preload.cts` (`window.dfdApi`), wire IPC handlers, tray actions
   (`run-now`, `open-logs`, `open-config`), `resolveLogsDir()`, native `Notification` +
   `shell.openExternal` click handler, and offline `--ui-test` / `--screenshot` mode in
   `src/main.ts`. (AC1, AC2, AC3, AC4)
5. **T5 — Electron UI test, docs screenshot, CI, `.env.example` & docs
   (`scripts/ui-test-electron.mjs`, `docs/screenshots/control-panel.png`, `package.json`,
   `.env.example`, `.github/workflows/ci.yml`, `README.md`, `ARCHITECTURE.md`, plan status).**
   Implement `npm run test:ui`, capture `docs/screenshots/control-panel.png`, wire `npm run test:ui`
   into CI `electron-smoke`, add `DFD_LOGS_DIR=` to `.env.example`, document Tray UI /
   notifications / `DFD_LOGS_DIR` and embed the screenshot in `README.md` and `ARCHITECTURE.md`
   (`#9` → `implemented`), and mark this plan `implemented`. (AC4)
6. **T6 — Verify & final `pro` review.** Run `npm run lint`, `npm run typecheck`,
   `npm run format:check`, `npm test`, `npm run test:coverage`, `npm run cspell`, `npm run build`,
   standalone `npm run smoke`, standalone `npm run test:ui`, and final whole-branch `pro` review.

## Acceptance

| AC  | How it will be met                                                                                                                                                                                        |
| :-- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC1 | Tray menu exposes status (running/paused, last poll, watched repos), Pause/Resume, `"Run now…"` (opens Control Panel form), `Open logs`, `Open config`, and `Quit`                                        |
| AC2 | `src/notifications.ts`, `src/github-source.ts`, `src/watcher.ts`, and `src/main.ts` emit native OS notifications for `plan-ready`, `run-blocked`, `question`, and `done`                                  |
| AC3 | Clicking any notification validates the `https://` GitHub issue URL via `isSafeExternalIssueUrl` and opens it in the system browser via `shell.openExternal`                                              |
| AC4 | `npm run test:ui` (`scripts/ui-test-electron.mjs`) tests the Control Panel UI & IPC end-to-end in Electron; real screenshot committed at `docs/screenshots/control-panel.png` and embedded in `README.md` |

## Non-goals

- Full fake-GitHub end-to-end integration test suite (`#10`).
- Installer, packaging, or code-signing (`#12`).
- In-app JSON config or keychain token editor (`Open config` opens the config file in the user's
  default editor, and `npm run setup` remains the keychain entry point).

## Risks

- **Electron sandboxed preload format:** With `sandbox: true` in an ESM (`"type": "module"`)
  package, Electron requires a CommonJS preload; compiling `src/preload.cts` → `dist/preload.cjs`
  keeps strict TypeScript checking while satisfying Electron's sandbox loader.
- **Headless CI notifications & UI test:** On Linux `xvfb-run` in CI, `Notification.isSupported()`
  may return `false` or lack a D-Bus notification daemon; guarding native notifications with
  `Notification.isSupported()` and testing `--ui-test` offline keeps CI deterministic.
- **`.env.example` doc-drift & link/spell checks:** Adding `DFD_LOGS_DIR` to `.env.example` must
  be documented in `README.md` (for `tests/config.test.ts` AC5), and the relative image link to
  `docs/screenshots/control-panel.png` must resolve cleanly for MegaLinter `lychee` and `cspell`.
