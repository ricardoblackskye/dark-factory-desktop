# #11 — Documentation: README, ARCHITECTURE, TESTING, ADRs and runbook

- **Issue:** ricardoblackskye/dark-factory-desktop#11 (parent epic #1)
- **Branch:** `feat/11-documentation-adrs-runbook`
- **Date:** 2026-12-29
- **Status:** plan — awaiting review

## Goal

Deliver complete, accurate, link-checked operator and contributor documentation: a one-command
Quick Start with a screenshot and explicit boundary statement in `README.md`, complete system
architecture and ASCII event flow in `ARCHITECTURE.md`, a fake-GitHub testing cookbook in
`TESTING.md`, the foundational ADR suite in `docs/adr/`, an operational runbook in
`docs/runbook.md`, updated `releasenotes.md`, and clean `.lycheeignore` / link-check hygiene.

## Design decisions

- **README Quick Start, screenshot & boundary (AC1):** Streamline `## Quick start` with a single
  one-command install, configure, build, and run invocation
  (`npm install && npm run setup && npm run build && npm start`, plus the PowerShell equivalent)
  paired with the Control Panel screenshot (`docs/screenshots/control-panel.png`). Keep
  `## The boundary` explicit (thin shell; rules live in `agent-eve`), update `## Status`,
  `## Scripts`, and `## Repository layout` (`tests/` = unit, contract, and E2E tests), and link
  `docs/runbook.md`. Preserve all four `.env.example` variables so `tests/config.test.ts` AC5 stays
  green.
- **ARCHITECTURE.md completeness (AC2):** Keep the boundary table, update the Components table
  (`#11` → `implemented`, `#12` → `planned`, linking ADRs `0001`–`0005`), expand the ASCII event
  flow diagram to show the full loop (GitHub board → source adapter → watcher + state store →
  Factory contract with `--answer-file` → `agent-eve` → redacted logs + native OS notifications →
  click opens browser), document the exact `dark-factory-desktop.state.json` v1 schema under
  `### Local state store`, and cross-link `docs/runbook.md` and the ADRs.
- **TESTING.md fake-GitHub cookbook (AC3):** Add a concise, copyable **"Testing against the fake
  GitHub server"** guide showing how to spin up `createFakeGitHubServer()`, load fixtures via
  `loadGitHubFixture(...)`, point `createGitHubSource({ apiBaseUrl: server.url, token })` at it,
  inject `429` / `500` errors via `queueError(...)`, pair with `createFakeFactorySpawn()`, and
  clean up in `afterEach` (with zero literal token or BasicAuth strings).
- **ADRs (`docs/adr/`, AC4):** Retain `docs/adr/0001-electron-tray-app.md` and
  `docs/adr/template.md`, add ADRs `0002`–`0005` recording the core architectural decisions
  implemented across `#4`–`#10`:
  - `0002-os-keychain-credentials-and-config-boundary.md` — OS keychain via `@napi-rs/keyring` and
    strict plaintext secret refusal in config (`#4`).
  - `0003-subprocess-factory-contract-and-answer-file.md` — `shell: false` spawn, per-reply `0600`
    `--answer-file`, and Windows Electron `node.exe` / `ELECTRON_RUN_AS_NODE` resolution (`#5`,
    `#8`).
  - `0004-local-state-store-and-idempotency.md` — atomic `0o600` temp + `fsync` + rename JSON state
    store, strict corrupt-file refusal, and mark-on-invoke idempotency (`#7`).
  - `0005-local-http-fake-github-and-injected-spawn-testing.md` — zero-dependency local
    `127.0.0.1:0` fake GitHub HTTP server, in-memory injected `spawn` harness, and enforced Vitest
    coverage gate (`#10`).
    Update `docs/adr/README.md` index table to list all five ADRs.
- **Operator runbook & release notes (`docs/runbook.md`, `releasenotes.md`):** Create
  `docs/runbook.md` covering first-time setup, OS file and keychain locations (Windows, macOS,
  Linux), day-to-day tray & Control Panel operation, and troubleshooting playbooks (`Not
configured` / `ConfigError`, corrupt `StateStoreError`, `403`/`429` rate limits & offline
  backoff, stuck/busy runs, PAT rotation, and single-instance / login-item behavior). Update
  `releasenotes.md` (`0.1.0 — unreleased`) to summarize `#2`–`#11`.
- **Link-check & `.lycheeignore` hygiene (AC5):** Audit every relative file link, `#anchor`
  fragment, and external URL across all Markdown files, avoid bare synthetic 404 URLs in docs,
  update `.lycheeignore` only if genuinely required, and run a local Markdown link-audit pass in
  T4 so MegaLinter `lychee` passes cleanly in CI.

## What will be added

| Thing                   | Shape                                                                                                                                                                             | Where         |
| :---------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------ |
| ADRs `0002`–`0005`      | Four accepted ADRs covering keychain/config, subprocess contract, local state store, and fake-GitHub/spawn testing + updated index                                                | `docs/adr/`   |
| Operator runbook        | `docs/runbook.md` — setup, OS file/keychain paths, tray operations, and incident/recovery playbooks                                                                               | `docs/`       |
| Core docs polish        | `README.md` (one-command Quick Start + screenshot + runbook link), `ARCHITECTURE.md` (full ASCII flow, schema, ADR links), `TESTING.md` (fake-GitHub cookbook), `releasenotes.md` | root          |
| Link-check verification | Full audit of relative paths, anchors, external URLs, and `.lycheeignore`                                                                                                         | root, `docs/` |

## Tasks

1. **T1 — ADRs `0002`–`0005` & `docs/adr/README.md` index.** Write
   `docs/adr/0002-os-keychain-credentials-and-config-boundary.md`,
   `docs/adr/0003-subprocess-factory-contract-and-answer-file.md`,
   `docs/adr/0004-local-state-store-and-idempotency.md`, and
   `docs/adr/0005-local-http-fake-github-and-injected-spawn-testing.md` following
   `docs/adr/template.md`, and update `docs/adr/README.md`. (AC4)
2. **T2 — Operator runbook & release notes (`docs/runbook.md`, `releasenotes.md`).** Author the
   operator runbook with setup, OS paths, tray/Control Panel operations, and troubleshooting
   playbooks, and update `releasenotes.md` for `#2`–`#11`. (AC1, AC5)
3. **T3 — Polish `README.md`, `ARCHITECTURE.md`, `TESTING.md`, `.lycheeignore` (if needed), and
   plan status.** Add one-command Quick Start + screenshot & runbook links in `README.md`, expand
   ASCII event flow / state schema / ADR links in `ARCHITECTURE.md`, add the fake-GitHub cookbook
   in `TESTING.md`, and mark this plan `implemented`. (AC1, AC2, AC3, AC5)
4. **T4 — Link audit, full verification & final `pro` review.** Verify every local file/anchor link
   and external URL across all Markdown files, run `npm run lint`, `npm run typecheck`,
   `npm run format:check`, `npm test`, `npm run test:coverage`, `npm run cspell`, `npm run build`,
   and dispatch final whole-branch `pro` review. (AC5)

## Acceptance

| AC  | How it will be met                                                                                                                              |
| :-- | :---------------------------------------------------------------------------------------------------------------------------------------------- |
| AC1 | `README.md` features a one-command Quick Start (install, configure, build, run) with the Control Panel screenshot and explicit boundary section |
| AC2 | `ARCHITECTURE.md` documents all components (with ADR links), full ASCII event flow, `agent-eve` contract, and `dark-factory-desktop.state.json` |
| AC3 | `TESTING.md` documents all test commands plus a copyable guide for writing tests against `createFakeGitHubServer` and `createFakeFactorySpawn`  |
| AC4 | `docs/adr/README.md` indexes `template.md` and ADRs `0001`–`0005` covering the core architectural decisions                                     |
| AC5 | All local paths, anchors, and external links across Markdown files are audited cleanly against `.lycheeignore` so MegaLinter `lychee` passes    |

## Non-goals

- No runtime application code changes (documentation-only issue).
- No packaging, installer, or code-signing work (`#12`).

## Risks

- **`lychee` link failures on synthetic URLs:** Avoid placing non-existent `https://...` example
  URLs in Markdown docs (use placeholders inside prose or verified/ignored URLs) so MegaLinter
  `SPELL_LYCHEE` passes with zero errors.
- **`cspell` & `.env.example` doc-drift:** Run `npm run cspell` and `npm test` (including
  `tests/config.test.ts` AC5) after all edits so spelling and `.env.example` documentation stay
  100% green.
