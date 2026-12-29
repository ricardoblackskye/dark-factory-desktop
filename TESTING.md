# Testing

## Run the tests

```sh
npm test                # Vitest unit, contract, and end-to-end suite
npm run test:coverage   # Vitest suite with v8 coverage and enforced thresholds
npm run smoke           # Build and run the Electron headless smoke test
npm run test:ui         # Build and run the Electron Control Panel UI & IPC test
```

Tests live in `tests/` and are written with [Vitest](https://vitest.dev/). No automated test makes
live network calls to GitHub or requires a local `agent-eve` checkout.

## Test structure

- **1:1 unit test mirror:** every testable `src/<module>.ts` module has a matching
  `tests/<module>.test.ts` file, enforced by a structural mirror guard in `tests/index.test.ts`
  (which also pins `APP_NAME` and `APP_VERSION` against `package.json`).
- **GitHub HTTP fixtures (`tests/fixtures/github/`):** deterministic JSON payloads covering
  labelled issues (`issues-labelled.json`), parked `needs-answer` issues (`issues-parked.json`),
  human, bot, Eve, and plan comments (`comments-human-and-bot.json`), and error responses
  (`rate-limit-403.json`, `rate-limit-429.json`, `server-error-500.json`).
- **Fake GitHub HTTP server (`tests/helpers/fake-github-server.ts`):** zero-dependency local
  `node:http` server bound to `127.0.0.1:0` with `ETag` / `If-None-Match` (`304 Not Modified`),
  `since` filtering, `Retry-After` / `X-RateLimit-*` headers, and `429` / `500` error injection.
- **Fake Factory `spawn` harness (`tests/helpers/fake-factory-spawn.ts`):** reusable injected
  in-memory `spawn` implementation that captures `command`, `args`, `cwd`, `env`, and live
  `--answer-file` contents while the fake child is running before emitting exit codes or signals.
- **Contract tests:** `tests/fake-github-server.test.ts` verifies the GitHub source adapter and
  token check over real local HTTP `fetch`, and `tests/factory-contract.test.ts` verifies `start`,
  `resume` + `--answer-file`, optional flags, exit codes, and answer-file cleanup.
- **End-to-end tests (`tests/e2e.test.ts`):** wires the real `createGitHubSource`,
  `createStateStore`, `createFactoryRunner` (with `fakeFactorySpawn`), `createWatcher`, and
  `createNotificationDispatcher` against `createFakeGitHubServer` for label → `start`, comment →
  `resume`, restart idempotency, `429`/`500` recovery, and manual `runNowForIssue`.

## Testing against the fake GitHub server

Use `createFakeGitHubServer` together with `loadGitHubFixture` (and optionally
`createFakeFactorySpawn`) to test polling, rate-limit backoff, and Factory dispatch over real local
HTTP without touching GitHub or `agent-eve`:

```ts
import { afterEach, describe, expect, it } from 'vitest'
import { createGitHubSource } from '../src/github-source.js'
import { createFakeFactorySpawn } from './helpers/fake-factory-spawn.js'
import {
  createFakeGitHubServer,
  loadGitHubFixture,
  type FakeGitHubServer,
} from './helpers/fake-github-server.js'

describe('my watcher or source test', () => {
  let server: FakeGitHubServer

  afterEach(async () => {
    await server?.close()
  })

  it('polls fixtures, handles 429 backoff, and captures factory spawns', async () => {
    server = await createFakeGitHubServer()
    const labelledIssues = loadGitHubFixture<unknown[]>('issues-labelled.json')
    server.setIssues('acme/widget', labelledIssues, '"etag-v1"')

    const source = createGitHubSource({
      apiBaseUrl: server.url,
      token: 'test-token',
    })

    // Inject a one-shot 429 rate-limit response before serving the fixture.
    server.queueError('/repos/acme/widget/issues', {
      status: 429,
      headers: { 'Retry-After': '10' },
      body: { message: 'API rate limit exceeded' },
    })

    const limited = await source.poll('acme/widget')
    expect(limited.rateLimited).toBe(true)

    const result = await source.poll('acme/widget')
    expect(result.events).toHaveLength(1)

    // Pair with createFakeFactorySpawn() for contract or end-to-end tests:
    const fakeSpawn = createFakeFactorySpawn({ exitCode: 0, stdout: ['done\n'] })
    // Pass `spawnImpl: fakeSpawn.spawn` into createFactoryRunner(...) and assert on `fakeSpawn.calls`.
    expect(fakeSpawn.calls).toEqual([])
  })
})
```

## Coverage gate & CI

- **Coverage thresholds (`vitest.config.ts`):** `85%` statements, `80%` branches, `85%` functions,
  and `85%` lines across `src/**/*.ts` (excluding thin CLI/Electron entrypoints).
- **Locally:** `.husky/pre-commit` runs `npm run lint` and `npm run typecheck`.
- **CI:** `.github/workflows/ci.yml` runs lint, typecheck, format check, `npm run test:coverage`
  (enforcing the coverage gate on every push and pull request), cspell, build, `npm run smoke`, and
  `npm run test:ui`.

## Standing rules

- **TDD:** a failing test first (RED), then the implementation (GREEN).
- **A plan per issue:** `.hermes/plans/YYYY-MM-DD_HHMM-<slug>.md`, committed on the feature branch.
- **Test with a fake GitHub:** implemented in `#10` via `tests/helpers/fake-github-server.ts`,
  `tests/helpers/fake-factory-spawn.ts`, and `tests/fixtures/github/`.
