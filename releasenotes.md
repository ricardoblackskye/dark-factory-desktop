# Release notes

## 0.1.0 — unreleased

- **Repository baseline (#2):** TypeScript ESM tooling, Vitest suite, ESLint + Prettier, cspell,
  Husky pre-commit hook, CI workflows, MegaLinter configuration, and initial docs skeleton.
- **Electron tray shell & single-instance lock (#3):** System tray icon and menu, single-instance
  enforcement (`app.requestSingleInstanceLock()`), Start at login support on Windows/macOS, and
  headless Electron smoke test (`npm run smoke`).
- **Configuration & OS keychain credentials (#4):** Strictly validated
  `dark-factory-desktop.config.json` refusing plaintext secret keys, OS keychain storage via
  `@napi-rs/keyring`, and `npm run setup` / `--verify` against `GET /user`.
- **Factory runner contract (#5):** Shell-free `agent-eve` subprocess invocation, per-reply `0600`
  answer files cleaned up on exit, redacted per-run log files, and per-`repo#issue` concurrency
  guard.
- **GitHub source adapter (#6):** Board-agnostic `IssueSource` seam with conditional `since` /
  `If-None-Match` (`304`) polling, PR/bot/Eve/plan filtering, and cursor-safe `403`/`429`
  rate-limit handling.
- **Atomic local state store (#7):** Per-`repo#issue` idempotency persisted via temp-file +
  `fsync` + atomic rename (`dark-factory-desktop.state.json`), corrupt-file refusal
  (`StateStoreError`), and mark-on-invoke dispatch.
- **Watcher core & backoff (#8):** Non-overlapping recursive polling loop, exponential backoff on
  network/5xx errors, rate-limit delay honoring, offline recovery, and pause/resume/stop controls.
- **Tray UI, Control Panel & native notifications (#9):** Live status, watched repos, `Run now…`,
  `Open logs`, `Open config`, isolated preload/IPC Control Panel (`sandbox: true`), clickable
  `https://`-validated OS notifications, and automated UI test (`npm run test:ui`).
- **Test suite & CI coverage gate (#10):** Local `127.0.0.1:0` fake GitHub HTTP server, injected
  `spawn` harness, contract & E2E suites, 1:1 source-to-test mirror guard, and unconditional CI
  coverage thresholds.
- **Documentation, ADRs & operator runbook (#11):** Updated `README.md`, `ARCHITECTURE.md`, and
  `TESTING.md`, ADRs `0001`–`0005`, `docs/runbook.md`, and automated Markdown link/doc tests.
