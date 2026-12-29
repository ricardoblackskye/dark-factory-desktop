# ADR 0003 — Subprocess Factory contract and answer file

- **Date:** 2026-12-22
- **Status:** accepted
- **Issue:** #5

## Context

`dark-factory-desktop` is a thin desktop shell: all workflow rules, approval classification, bot
filtering, and ledger writes live in `agent-eve`. When the watcher detects a new `dark-factory`
label or a human reply on a parked `needs-answer` issue, the desktop app must invoke `agent-eve`'s
local runner (`df:local-run`) cleanly and safely across Windows, macOS, and Linux.

This boundary introduces several operational hazards:

- Invoking a shell (`shell: true`) with untrusted issue metadata or human reply text risks command
  injection and platform-specific quoting bugs.
- Passing human reply text on `argv` exposes potentially sensitive comment bodies in process
  listings (`ps`, Task Manager) and hits OS command-line length limits.
- Concurrent events for the same ticket could spawn overlapping runs against the same workspace.
- On Windows, spawning `npm` directly with `shell: false` fails to launch because `npm` is a `.cmd`
  shim, and inside Electron `process.execPath` points to `electron.exe` rather than `node.exe`.

## Decision

We invoke `agent-eve` as an isolated child process (`src/factory-runner.ts`) via
`node:child_process` `spawn` with `shell: false`, using `config.agentEvePath` as `cwd` and an
explicit, validated CLI flag contract (`--repo`, `--issue`, optional `--resume`, `--answer-file`,
`--workspace-root`, and `--allow-remote-store`):

- **Per-reply `0600` answer file:** For `resume` runs carrying a human reply, the runner creates a
  dedicated temporary directory (`0700` on POSIX), writes the reply to `answer.txt` (`0600`), passes
  only `--answer-file <path>` on `argv`, and deletes the temporary directory in a `finally` block
  regardless of exit code or error.
- **Per-ticket concurrency guard:** The runner tracks active runs by normalized `repo#issue` key and
  immediately returns `{ status: 'busy' }` if a second run is requested for the same ticket while
  one is still active.
- **Redacted per-run logs:** Combined stdout and stderr are streamed line-by-line through
  `redactSecrets` to `logs/<owner>/<repo>/<issue>-<timestamp>.log` (`0600` on POSIX) with start and
  end metadata headers and the recorded exit code/signal.
- **Windows Electron command resolution (`#8`):** `resolveSpawnCommand` resolves `npm` / `npm.cmd`
  on Windows without a shell by locating `node.exe` on `PATH` (preferring a valid `npm_execpath` or
  sibling `npm-cli.js`), falling back to `process.execPath` with `ELECTRON_RUN_AS_NODE=1` when
  `npm_execpath` is set.

## Alternatives considered

| Option                               | Why not                                                                                                                                     |
| :----------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------ |
| Shell invocation (`shell: true`)     | Opens command-injection and quoting hazards on Windows and POSIX when passing paths or arguments.                                           |
| Reply body via `argv`                | Exposes human reply text in OS process lists and run logs, and can exceed Windows command-line length limits.                               |
| Reply body via `stdin`               | Couples runner invocation to interactive pipe protocols and does not match `agent-eve`'s `--answer-file` CLI contract.                      |
| Direct in-process `agent-eve` import | Collapses the repository boundary, drags `agent-eve` runtime dependencies and `.env.local` assumptions into Electron, and breaks isolation. |

## Consequences

- **Easier:**
  - Strict separation of concerns: `dark-factory-desktop` never duplicates `agent-eve`'s store,
    sandbox, or approval-classification logic.
  - Human reply bodies stay off `argv`, out of process listings, and are cleaned up deterministically
    after every run.
  - `spawnImpl` and `resolveSpawnCommand` are injectable, enabling fast, deterministic contract
    tests without spawning real `agent-eve` processes.
- **Harder / Must be handled:**
  - `agent-eve`'s `scripts/dark-factory-local-run.ts` enforces a strict CLI allow-list, so any new
    flag added on either side must be coordinated as a contract change.
  - Temporary file cleanup on Windows requires retry handling (`maxRetries: 5`) to tolerate brief
    antivirus or child-process handle release delays.

<!-- cspell:words execpath -->
