# #7 — Local state store: idempotency on the comment id

- **Issue:** ricardoblackskye/dark-factory-desktop#7 (parent epic #1)
- **Branch:** `feat/7-local-state-store`
- **Date:** 2026-12-22
- **Status:** plan — awaiting review

## Goal

Persist a local record of handled events per `repo#issue` in the OS app-data directory so a restart
or re-delivered reply can never invoke the Dark Factory runner twice, with atomic writes (temp +
rename), strict refusal of corrupt files, configurable path, and startup path logging.

## Design decisions

- **Path resolution (`resolveStatePath`, AC1, AC5):** File name `dark-factory-desktop.state.json`.
  Resolution order: explicit `statePath` option (or optional `statePath` in
  `dark-factory-desktop.config.json`) → `DFD_STATE_PATH` env var → OS app-data directory
  (`%APPDATA%\dark-factory-desktop\dark-factory-desktop.state.json` on Windows,
  `~/Library/Application Support/dark-factory-desktop/dark-factory-desktop.state.json` on macOS,
  `$XDG_DATA_HOME` or `~/.local/share/dark-factory-desktop/dark-factory-desktop.state.json` on
  Linux). Resolved path is logged at startup in both `createStateStore` (via `SafeLogger`) and
  `src/main.ts`.
- **Persisted schema (`version: 1`):** Keyed by `${repo.toLowerCase()}#${issue}` storing
  `lastHandledCommentId: string | null`, a bounded deduplicated `handledCommentIds: string[]` (up to
  200 recent IDs per issue so out-of-order or non-numeric IDs are also never replayed),
  `lastHandledStartTimestamp?: string` (for `issue-labelled` events where `commentId` is `null`),
  and `updatedAt`.
- **Atomic writes & corrupt-file refusal (AC3):** Missing file (`ENOENT`) initializes cleanly to
  `{ version: 1, issues: {} }`. Any unreadable, invalid JSON, wrong-version, or malformed file
  throws `StateStoreError` naming the path without overwriting or resetting the corrupt file. Writes
  go to a sibling temp file (`openSync(..., 'wx', 0o600)` + `writeSync` + `fsyncSync` + `closeSync`,
  `chmodSync(0o600)` on POSIX) followed by `renameSync` (with short Windows `EPERM`/`EBUSY` retry)
  and in-memory rollback if persistence fails.
- **Mark-on-invoke idempotency (AC2, AC4):** `dispatchEventIdempotently(store, event, invoke)` checks
  `store.hasHandled(event)` first (skipping duplicates without invoking), then marks the event
  handled immediately when invoking `invoke(event)` so concurrent duplicates or mid-run restarts
  never replay; `agent-eve`'s ledger remains the backstop.

## What will be added

| Thing              | Shape                                                                                                                                                                    | Where      |
| :----------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------- |
| Config option      | `src/config.ts` — optional `statePath?: string` in `AppConfig` and `ALLOWED_KEYS` (backward-compatible)                                                                  | `src/`     |
| Local state store  | `src/state-store.ts` — `StateStoreError`, `resolveStatePath`, `createStateStore`, `dispatchEventIdempotently` (atomic temp+rename, `fsyncSync`, corrupt-file refusal)    | `src/`     |
| Startup log        | `src/main.ts` — logs resolved state store path at startup via `createSafeLogger`                                                                                         | `src/`     |
| Unit tests (TDD)   | `tests/config.test.ts` (optional `statePath`) + `tests/state-store.test.ts` (restart replay, duplicate count `=== 1`, atomic write, corrupt refusal, path & startup log) | `tests/`   |
| Docs & env example | `.env.example` (`DFD_STATE_PATH`), `README.md` (status, `statePath`, `DFD_STATE_PATH`, Local state store section), `ARCHITECTURE.md` (`#7` → `implemented`)              | root, docs |

## Tasks

1. **T1 — Optional `statePath` config field (`src/config.ts` + `tests/config.test.ts`, TDD: RED →
   GREEN).** Add optional `statePath?: string` (trimmed non-empty string when provided, omitted when
   `undefined`) to `AppConfig` and `ALLOWED_KEYS`. (AC5)
2. **T2 — Local state store & idempotent dispatch (`src/state-store.ts` + `tests/state-store.test.ts`,
   TDD: RED → GREEN).** Implement `StateStoreError`, `resolveStatePath`, `createStateStore`
   (`filePath`, `hasHandled`, `getLastHandledCommentId`, `markHandled`), and
   `dispatchEventIdempotently` with atomic temp+rename+`fsyncSync` writes, strict corrupt-file
   refusal, rollback on write failure, and startup path logging. (AC1–AC5)
3. **T3 — Startup state path logging in `src/main.ts`.** Log resolved state store path at Electron
   startup via `createSafeLogger` + `resolveStatePath()`. (AC5)
4. **T4 — `.env.example`, docs & plan status.** Add `DFD_STATE_PATH=` to `.env.example`, document
   `DFD_STATE_PATH`, optional `statePath`, and the local state store in `README.md` and
   `ARCHITECTURE.md` (`#7` → `implemented`, add `src/state-store.ts`), and mark this plan
   `implemented`.
5. **T5 — Verify.** Run `npm run lint`, `npm run typecheck`, `npm run format:check`, `npm test`,
   `npm run test:coverage`, `npm run cspell`, `npm run build`, and `npm run smoke`.

## Acceptance

| AC  | How it will be met                                                                                                                                            |
| :-- | :------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AC1 | `createStateStore` persists `lastHandledCommentId` (and bounded `handledCommentIds`) per `repo#issue` in OS app-data dir; reopening on restart skips replay   |
| AC2 | `dispatchEventIdempotently` + unit test asserts duplicate events (same `commentId`, concurrent, and across restart) yield `invokeCount === 1`                 |
| AC3 | Atomic sibling temp file (`0o600` + `fsyncSync`) + `renameSync`; corrupt/invalid JSON or schema throws `StateStoreError` leaving corrupt file bytes untouched |
| AC4 | `dispatchEventIdempotently` calls `store.markHandled(event)` when invoking the runner (verified inside `invoke` callback and on mid-run rejection)            |
| AC5 | Path configurable via `statePath` option/config and `DFD_STATE_PATH` env var; resolved path logged at startup in `createStateStore` and `src/main.ts`         |

## Non-goals

- No polling scheduler or backoff loop (`#8`), no tray UI / notifications (`#9`), and no changes to
  `agent-eve`'s ledger.

## Risks

- **Windows `renameSync` `EPERM`/`EBUSY`:** Antivirus or indexers can briefly lock the target file
  on Windows; mitigated with a short retry loop on `EPERM`/`EBUSY` and temp-file cleanup on failure.
- **NTFS vs POSIX `0o600` mode:** Passes `0o600` to `openSync` and calls `chmodSync(0o600)` on
  POSIX; tests assert `mode & 0o777 === 0o600` on POSIX (`ubuntu-24.04` CI).
- **`.env.example` doc-drift check:** Adding `DFD_STATE_PATH` to `.env.example` must be paired with
  documenting `DFD_STATE_PATH` in `README.md` so `tests/config.test.ts` AC5 test stays green.
