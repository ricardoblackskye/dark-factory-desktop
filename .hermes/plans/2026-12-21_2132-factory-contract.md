# #5 — Factory contract: invoke the local agent-eve runner (start and resume)

- **Issue:** ricardoblackskye/dark-factory-desktop#5 (parent epic #1)
- **Branch:** `feat/5-factory-contract`
- **Date:** 2026-12-21
- **Status:** plan — awaiting review

## Goal

Build the local Factory runner adapter that invokes `agent-eve` for **start** and **resume** runs,
streams redacted stdout + stderr to per-run log files with recorded exit codes, enforces at most one
active run per `repo#issue`, passes human replies exclusively via a per-reply `0600` answer file
that is removed after the run, and refuses missing or wrong `agentEvePath` configurations with
actionable errors.

## Contract (as `agent-eve` exposes it today)

- **Start:**
  `npm run df:local-run -- --repo <owner>/<repo> --issue <n> [--workspace-root <path>] [--allow-remote-store]`
  in `agentEvePath`.
- **Resume:** same with `--resume` and `--answer-file <path>` (the reply body is file data, never a
  command-line argument; one file per reply, `0600`, deleted after the run).
- **Strict CLI allow-list & `.env.local` boundary:** `scripts/dark-factory-local-run.ts` rejects any
  unknown CLI argument with exit code `2` (`unknown argument`), and loads `agent-eve`'s own
  `.env.local` (`loadLocalEnv()`) for local file-based vs sandbox/hosted store configuration. The
  desktop shell therefore emits **only** the documented flags above and never duplicates
  `agent-eve`'s store/sandbox settings.
- **Known `agent-eve` gap:** `scripts/dark-factory-local-run.ts` forwards `--repo`, `--issue`,
  `--workspace-root`, `--allow-remote-store`, and `--resume`, but does not yet forward
  `--answer-file` to the underlying runner (`resolveRunnerAnswer`). This desktop adapter implements
  the `--answer-file` contract cleanly; the one-line passthrough in `agent-eve` is tracked
  separately in the epic.

## Decisions (agreed 2026-12-21)

- **AC2 concurrency (refuse immediately):** Maintain an in-memory active-run map keyed by
  `${repo.toLowerCase()}#${issue}`. A second event while a run is active on the same `repo#issue`
  returns `{ status: 'busy', repo, issue, activeRunStartedAt }` immediately without spawning a
  second runner, letting the watcher (`#8`) re-evaluate board state after the active run finishes.
  Different issues run concurrently without blocking each other.
- **AC5 `agentEvePath` validation:** Verify `agentEvePath` exists and is a directory. When
  `factoryCommand` references `df:local-run`, also verify `package.json` exists inside
  `agentEvePath` and defines `scripts['df:local-run']`, catching both missing paths and pointing at
  the wrong repository.
- **Logs directory, `--workspace-root` & `--allow-remote-store`:** Default `logsDir` to `<cwd>/logs`
  (matching `.gitignore`'s `logs/`, overridable via options for tests and packaged builds), writing
  to `logs/<owner>/<repo>/<issue>-<filename-safe-UTC-timestamp>.log`. Support optional
  `workspaceRoot?: string` and `allowRemoteStore?: boolean` both in `AppConfig`
  (`dark-factory-desktop.config.json`, for test and run flexibility) and on `FactoryRunRequest`
  (per-request overrides take precedence; omitted when not set).
- **Windows Node 24 safe `npm` spawn:** Never use `shell: true` (avoids command-injection surface
  and Node 24's Windows `EINVAL` on `.cmd` spawns). When `factoryCommand[0]` is `'npm'` or
  `'npm.cmd'` on `win32`, resolve `npm-cli.js` (via `process.env.npm_execpath` or sibling
  `node_modules/npm/bin/npm-cli.js` next to `process.execPath`) and invoke `process.execPath`
  directly with `shell: false`.
- **Per-reply `0600` answer file:** Write the reply body into a private temp directory
  (`mkdtempSync`, `0o700`) as `answer.txt` with `mode: 0o600` (plus explicit `chmodSync(0o600)` on
  POSIX), pass only the file path via `--answer-file`, never put reply text on `argv`/env/logs, and
  always remove the temp directory in `finally` (on exit `0`, non-`0`, or spawn failure).

## What will be added

| Thing          | Shape                                                                                                                                                                                                 | Where      |
| :------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------- |
| Config options | `src/config.ts` — optional `workspaceRoot?: string` and `allowRemoteStore?: boolean` in `AppConfig` (backward-compatible with existing 5-field configs)                                               | `src/`     |
| Factory runner | `src/factory-runner.ts` — `FactoryRunnerError`, `validateRunRequest`, `validateAgentEvePath`, `buildFactoryArgs`, `resolveSpawnCommand`, `buildRunLogPath`, `createFactoryRunner`                     | `src/`     |
| Unit tests     | `tests/config.test.ts` (optional fields) + `tests/factory-runner.test.ts` (pure helpers + real child-process fake runner tests for start/resume args, exit codes, `0600` answer file, logs, and lock) | `tests/`   |
| Docs & cspell  | `ARCHITECTURE.md` (`#5` → `implemented`, add `src/factory-runner.ts`), `README.md` (status, optional config fields, Factory runner contract & log layout), `.cspell.json` (if needed)                 | root, docs |

## Tasks

1. **T1 — Optional config fields (`src/config.ts` + `tests/config.test.ts`, TDD: RED → GREEN).**
   Write failing tests first, then add optional `workspaceRoot?: string` (non-empty trimmed string
   when provided) and `allowRemoteStore?: boolean` (boolean when provided) to `AppConfig` and
   `ALLOWED_KEYS` while keeping 5-field configs 100% valid.
2. **T2 — Pure contract helpers & `agentEvePath` validation (`src/factory-runner.ts` +
   `tests/factory-runner.test.ts`, TDD: RED → GREEN).** Write failing unit tests first, then
   implement:
   - `FactoryRunnerError` (typed error for invalid `agentEvePath`, invalid `repo`/`issue`, invalid
     `factoryCommand`, or spawn failure);
   - `validateRunRequest(request)` — validates `owner/repo` (no `.`/`..`), positive integer `issue`,
     rejects `replyBody` on `'start'`, rejects empty/whitespace `workspaceRoot`;
   - `validateAgentEvePath(agentEvePath, factoryCommand)` — rejects missing path, non-directory,
     unreadable/invalid `package.json`, or missing `scripts['df:local-run']` when `factoryCommand`
     references `df:local-run`;
   - `buildFactoryArgs(factoryCommand, request, answerFilePath?)` — exact start & resume args
     (`--repo`, `--issue`, `--resume`, `--answer-file`, optional `--workspace-root`, optional
     `--allow-remote-store`), never emitting unknown flags or `replyBody`;
   - `resolveSpawnCommand(factoryCommand, options?)` — Windows Node 24 `npm` → `npm-cli.js`
     resolution with `shell: false`;
   - `formatLogTimestamp(date)` and `buildRunLogPath(logsDir, repo, issue, now)` — filename-safe UTC
     timestamp (no colons) producing `logs/<owner>/<repo>/<issue>-<timestamp>.log`. (AC1, AC4, AC5)
3. **T3 — Runner execution, `0600` answer file, redacted run logs & per-issue concurrency guard
   (`src/factory-runner.ts` + `tests/factory-runner.test.ts`, TDD: RED → GREEN).** Write failing
   real-child-process fake runner tests first, then implement `createFactoryRunner`:
   - `run(request)` returning
     `{ status: 'completed', ok, exitCode, signal, logPath, durationMs, repo, issue, mode }` or
     `{ status: 'busy', repo, issue, activeRunStartedAt }`;
   - Merges config defaults (`workspaceRoot`, `allowRemoteStore`) with per-request overrides;
   - Streams stdout + stderr through `redactSecrets` (`src/logger.ts`) into the log file with a
     structured header (without reply body) and footer recording exit code, signal, and duration;
   - Creates per-reply `0600` answer file on resume when `replyBody` is provided and deletes it in
     `finally` (after exit `0`, exit non-`0`, or spawn error);
   - Real Node fake runner tests assert: exact start/resume `argv` (including optional
     `--workspace-root` and `--allow-remote-store`), `cwd === agentEvePath`, exit code propagation
     (`0`, `1`, `42`), answer file contents + `0o600` mode (on POSIX) during execution and removal
     afterward, reply text absent from `argv` and log file, redacted log contents + recorded exit
     code, per-`repo#issue` busy refusal + parallel runs on distinct issues, and `agentEvePath`
     rejection before spawning. (AC1–AC5)
4. **T4 — Docs, cspell & plan status.** Update `ARCHITECTURE.md` (`#5` → `implemented`, add
   `src/factory-runner.ts` to current inventory, note the `agent-eve` `--answer-file` passthrough
   gap and `.env.local` boundary), `README.md` (status, optional `workspaceRoot`/`allowRemoteStore`
   config fields, Factory runner contract & `logs/<repo>/<issue>-<timestamp>.log` layout),
   `.cspell.json` (if needed), and mark this plan's Status as `implemented`.
5. **T5 — Verify.** Run `npm run lint`, `npm run typecheck`, `npm run format:check`, `npm test`,
   `npm run test:coverage`, `npm run cspell`, `npm run build`, and `npm run smoke`.

## Acceptance

| AC  | How it will be met                                                                                                                                                               |
| :-- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC1 | `createFactoryRunner` streams redacted stdout + stderr to `logs/<owner>/<repo>/<issue>-<timestamp>.log` and writes exit code, signal, and duration to the log footer and result  |
| AC2 | Per-`repo#issue` active-run map refuses concurrent runs on the same issue (`{ status: 'busy' }`) while allowing different issues to run concurrently                             |
| AC3 | Per-reply `answer.txt` created in a private temp dir with `mode: 0o600` (+ `chmodSync` on POSIX), passed only via `--answer-file`, removed in `finally`, never present on `argv` |
| AC4 | `tests/factory-runner.test.ts` injects a fake Node runner and asserts exact start/resume args (incl. `--workspace-root` / `--allow-remote-store`), `cwd`, and exit codes         |
| AC5 | `validateAgentEvePath` refuses missing paths, non-directories, and directories missing `package.json` / `scripts['df:local-run']` with an actionable `FactoryRunnerError`        |

## Non-goals

- No GitHub polling adapter (`#6`), no local state store (`#7`), no polling scheduler/backoff
  (`#8`), no tray UI/notifications (`#9`), and no edits to the separate `agent-eve` repository.

## Risks

- **NTFS vs POSIX `0o600` permissions:** Windows NTFS ignores POSIX mode bits; the code passes
  `mode: 0o600` and calls `chmodSync(0o600)` on POSIX, and tests assert `mode & 0o777 === 0o600` on
  POSIX (verified on `ubuntu-24.04` CI) plus file existence/deletion on both Windows and Linux.
- **Node 24 Windows `.cmd` `EINVAL`:** Spawning `npm.cmd` with `shell: false` throws `EINVAL` on
  Node 24 Windows; mitigated by resolving `npm-cli.js` via `process.execPath` with `shell: false`.
- **Windows `EBUSY` on temp dir cleanup:** Waiting for child `'close'` before removing the private
  answer temp directory (with a short retry loop in `finally`) avoids transient file-lock failures.
- **`agent-eve` `--answer-file` passthrough gap:** Documented in the contract and `ARCHITECTURE.md`;
  desktop side passes `--answer-file` cleanly so the one-line `agent-eve` fix works immediately.
