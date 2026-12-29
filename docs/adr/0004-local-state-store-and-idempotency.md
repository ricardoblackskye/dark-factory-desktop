# ADR 0004 — Local state store and idempotency

- **Date:** 2026-12-22
- **Status:** accepted
- **Issue:** #7

## Context

The watcher polls GitHub on a recurring interval and may restart at any time (user restart, OS
reboot, crash, or network recovery). Because GitHub's `since` parameter is inclusive and poll cycles
can observe previously seen issues or comments after a restart, `dark-factory-desktop` needs local
persistence to avoid spawning duplicate Factory runs for events it has already handled.

At the same time, a corrupt or half-written state file must never silently reset state and replay
historical comments into duplicate runs.

## Decision

We persist per-ticket handled-event state in a local JSON file (`dark-factory-desktop.state.json`,
schema `version: 1`) implemented in `src/state-store.ts`, stored in the OS app-data directory
(overridable via `statePath` in config or `DFD_STATE_PATH`) and logged at startup:

- **Per-issue tracking:** Keyed by lowercase `repo#issue`, recording `lastHandledCommentId`, a
  bounded `handledCommentIds` history (up to 200 recent comment IDs), `lastHandledStartTimestamp`
  for `issue-labelled` events, and `updatedAt`.
- **Atomic writes:** Every update writes to a unique sibling temporary file opened exclusively
  (`openSync(..., 'wx', 0o600)`), flushes to disk with `fsyncSync`, tightens permissions on POSIX,
  and replaces the target via `renameSync` with a short retry loop for transient Windows
  file-locking errors.
- **Strict corrupt-file refusal:** A missing file initializes cleanly to an empty `version: 1`
  store, whereas unreadable files, invalid JSON, wrong schema versions, or malformed records throw
  `StateStoreError` instead of silently resetting state.
- **Mark-on-invoke idempotency:** `dispatchEventIdempotently` checks `hasHandled(event)` and calls
  `markHandled(event)` before invoking the runner, preventing duplicate local spawns across retries
  or restarts while relying on `agent-eve`'s ledger as the authoritative backstop.

## Alternatives considered

| Option                       | Why not                                                                                                                |
| :--------------------------- | :--------------------------------------------------------------------------------------------------------------------- |
| SQLite database              | Adds a native dependency and schema-migration overhead for a small key-value map of per-issue cursors.                 |
| In-memory-only deduplication | Lost on every app restart, causing previously handled labels and comments to be re-dispatched after a reboot.          |
| Silent reset on corrupt JSON | Masks disk corruption and can trigger duplicate Factory runs for historical comments already processed by `agent-eve`. |

## Consequences

- **Easier:**
  - Zero external dependencies; human-readable JSON file that operators can examine or back up
    directly during troubleshooting.
  - Crash-safe writes prevent half-written JSON files, and memory rollback restores the in-memory
    record if a disk write fails.
  - Clear failure mode: corrupt state files fail fast with `StateStoreError` and the exact file
    path.
- **Harder / Must be handled:**
  - Operators must repair or remove a corrupt `dark-factory-desktop.state.json` manually (documented
    in the runbook) rather than expecting automatic recovery.
  - Mark-on-invoke means if a run fails before `agent-eve` makes progress, re-running that exact
    event requires using the Control Panel's manual **Run now** control.
  - Future schema changes beyond `version: 1` will require an explicit migration step in
    `loadStateFile`.
