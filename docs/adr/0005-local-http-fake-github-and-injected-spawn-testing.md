# ADR 0005 — Local HTTP fake GitHub and injected spawn testing

- **Date:** 2026-12-29
- **Status:** accepted
- **Issue:** #10

## Context

`dark-factory-desktop` integrates with two external boundaries: the GitHub REST API (polling issues,
comments, conditional `ETag`/`304` requests, `since` cursors, and `403`/`429`/`500` error handling)
and the local `agent-eve` CLI runner (`spawn`, `--answer-file` lifecycle, exit codes, and signals).

Testing these boundaries against live GitHub repositories or a real `agent-eve` checkout would make
CI flaky, slow, rate-limited, and dependent on external credentials. Conversely, mocking `fetch` or
`child_process` ad-hoc inside individual unit tests misses real HTTP header behavior, URL query
encoding, and end-to-end interaction across the watcher, state store, runner, and notifications.

## Decision

We built a deterministic, offline test harness with zero extra test-only network dependencies:

- **Local `node:http` fake GitHub server (`tests/helpers/fake-github-server.ts`):** Binds to
  `127.0.0.1:0` and serves JSON fixtures from `tests/fixtures/github/` with real HTTP handling for
  `GET /user`, `GET /repos/:owner/:repo/issues`, and `GET /repos/:owner/:repo/issues/comments`,
  including `ETag` / `If-None-Match` (`304 Not Modified`), `since` filtering, rate-limit headers,
  and deterministic `429` / `500` error injection.
- **Injected `spawn` harness (`tests/helpers/fake-factory-spawn.ts`):** `createFakeFactorySpawn`
  provides an in-memory `ChildProcess` double injected via `FactoryRunnerOptions.spawnImpl` that
  records exact `command`, `args`, `cwd`, and `env` and reads live `--answer-file` contents while
  the fake child is running (before `finally` cleanup deletes the temp file).
- **Contract and E2E suites:** `tests/fake-github-server.test.ts`, `tests/factory-contract.test.ts`,
  and `tests/e2e.test.ts` exercise the real `fetch`, `createGitHubSource`, `createStateStore`,
  `createFactoryRunner`, `createWatcher`, and `createNotificationDispatcher` end-to-end with zero
  live network calls.
- **Structural mirror guard & enforced coverage gate:** `tests/index.test.ts` enforces a 1:1
  `src/<module>.ts` ↔ `tests/<module>.test.ts` mirror for testable modules, and `vitest.config.ts`
  enforces Vitest v8 coverage thresholds (`85%` statements, `80%` branches, `85%` functions, `85%`
  lines) unconditionally in CI via `npm run test:coverage`.

## Alternatives considered

| Option                            | Why not                                                                                                                             |
| :-------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------- |
| `msw` or `nock` dependency        | Adds extra runtime/interception dependencies and patches Node internals when a ~250-line `node:http` server exercises real sockets. |
| Mocking `fetch` only              | Bypasses real HTTP parsing, header casing, `304` empty-body semantics, and query-string encoding bugs.                              |
| Live GitHub sandbox repository    | Requires CI tokens, introduces network flakiness and rate limits, and cannot reliably trigger `429` or `500` recovery paths.        |
| Real `agent-eve` subprocess in CI | Requires a second repository checkout, AI provider configuration, and slow subprocess execution inside desktop CI.                  |

## Consequences

- **Easier:**
  - The entire unit, contract, and E2E suite runs offline in a few seconds on Windows, macOS, and
    Linux with zero secrets required.
  - Real `fetch` requests traverse the local loopback TCP stack, catching header, status, and URL
    encoding regressions.
  - Every new `src/` module is automatically checked for a matching unit test and held to the
    `85/80/85/85` coverage floor in CI.
- **Harder / Must be handled:**
  - Fixture payloads in `tests/fixtures/github/` and route behavior in
    `tests/helpers/fake-github-server.ts` must be updated if GitHub API fields used by
    `src/github-source.ts` change.
  - The injected `spawn` harness verifies the CLI contract from `dark-factory-desktop`'s side, so
    real `agent-eve` CLI compatibility must still be checked manually when `agent-eve`'s flags
    evolve.
