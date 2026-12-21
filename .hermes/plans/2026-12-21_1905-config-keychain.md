# #4 — Configuration model and GitHub credentials (OS keychain)

- **Issue:** ricardoblackskye/dark-factory-desktop#4 (parent epic #1)
- **Branch:** `feat/4-config-keychain`
- **Date:** 2026-12-21
- **Status:** plan — awaiting review

## Goal

Provide one validated configuration file (`dark-factory-desktop.config.json`) for watched repos, the
local `agent-eve` checkout, allowed users, poll interval, and factory command; store and read the
GitHub token exclusively via the OS keychain (never plaintext on disk, never logged); add
`npm run setup` to store and verify the token against GitHub `/user`; prove with negative assertions
that tokens never appear in logs; and document every variable in `.env.example`.

## Decisions (agreed 2026-12-21)

- **OS keychain:** `@napi-rs/keyring` (`^2.1.2`, runtime dependency) behind an injectable
  `SecretStore` interface (`getSecret`, `setSecret`, `deleteSecret`). Uses native Windows Credential
  Manager, macOS Keychain, and Linux Secret Service via prebuilt N-API binaries (no `node-gyp`),
  works identically in both plain Node (`npm run setup`) and Electron (`src/main.ts`), and is cleanly
  mockable in unit tests and headless CI.
- **Config path & validation:** Default to the OS app-config directory
  (`%APPDATA%\dark-factory-desktop\dark-factory-desktop.config.json` on Windows,
  `~/Library/Application Support/dark-factory-desktop/dark-factory-desktop.config.json` on macOS,
  `$XDG_CONFIG_HOME` or `~/.config/dark-factory-desktop/dark-factory-desktop.config.json` on Linux),
  overridable via `DFD_CONFIG_PATH`. Use a zero-dependency strict TypeScript validator that collects
  all field-level actionable errors, rejects unknown keys (with an explicit security refusal if
  token-like keys such as `githubToken`, `token`, `pat`, or `secret` appear), and validates
  `factoryCommand` as a non-empty `string[]` argv array (standard example:
  `["npm", "run", "df:local-run", "--"]`).
- **`npm run setup` flow:** Reads the token from `DFD_GITHUB_TOKEN` or a masked interactive TTY
  prompt (or reads the stored keychain token when invoked with `--verify`), verifies it against
  `GET https://api.github.com/user`, stores only verified tokens in the OS keychain, and logs only
  the authenticated GitHub login through a redacting safe logger.

## What will be added

| Thing              | Shape                                                                                                                                                                                                             | Where      |
| :----------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------- |
| Safe logger        | `src/logger.ts` — `redactSecrets`, `createSafeLogger` (scrubs registered secrets and GitHub token prefixes `ghp_`, `github_pat_`, `gho_`, `ghu_`, `ghs_`, `ghr_` → `[REDACTED]`)                                  | `src/`     |
| Config model       | `src/config.ts` — `resolveConfigPath`, `validateConfig`, `loadConfig`, `ConfigError`, `AppConfig` (strict validation, actionable errors, refuses plaintext token keys)                                            | `src/`     |
| OS keychain        | `src/keychain.ts` — `SecretStore`, `KEYCHAIN_SERVICE`, `KEYCHAIN_ACCOUNT`, `createKeyringSecretStore` wrapping `@napi-rs/keyring` (`Entry`)                                                                       | `src/`     |
| GitHub auth check  | `src/github-auth.ts` — `verifyGitHubToken` calling `GET /user` with injectable `fetch` and base URL; never echoes tokens in errors                                                                                | `src/`     |
| Setup CLI          | `src/setup.ts` (`runSetup`, injectable core logic) + `src/setup-cli.ts` (thin CLI entry for `npm run setup`, excluded from Vitest coverage alongside `src/cli.ts` and `src/main.ts`)                              | `src/`     |
| Unit tests (TDD)   | `tests/logger.test.ts`, `tests/config.test.ts` (incl. `.env.example` ↔ `README.md` doc-drift check), `tests/keychain.test.ts`, `tests/github-auth.test.ts`, `tests/setup.test.ts` (incl. AC4 negative assertions) | `tests/`   |
| Tooling & env docs | `package.json` (`@napi-rs/keyring` dependency, `setup` script), `vitest.config.ts`, `.cspell.json`, `.env.example` (`DFD_CONFIG_PATH`, `DFD_GITHUB_TOKEN`), `README.md`, `ARCHITECTURE.md`                        | root, docs |

## Tasks

1. **T1 — Dependency & tooling wiring.** Install `@napi-rs/keyring@^2.1.2` in `dependencies`; add
   `"setup": "tsx src/setup-cli.ts"` to `package.json`; add `'src/setup-cli.ts'` to
   `coverage.exclude` in `vitest.config.ts` alongside `'src/cli.ts'` and `'src/main.ts'`; add new
   technical terms (`keychain`, `keyring`, `keyutils`, `libsecret`, `napi`) to `.cspell.json`.
2. **T2 — Safe logger & secret redaction (`src/logger.ts`, TDD: RED → GREEN).** Write failing unit
   tests in `tests/logger.test.ts` first, then implement `redactSecrets` (scrubs registered secret
   values and GitHub token patterns `ghp_`, `github_pat_`, `gho_`, `ghu_`, `ghs_`, `ghr_`) and
   `createSafeLogger`.
3. **T3 — Configuration model & strict validator (`src/config.ts`, TDD: RED → GREEN).** Write
   failing unit tests in `tests/config.test.ts` first, then implement `resolveConfigPath`,
   `validateConfig`, `loadConfig`, and `ConfigError` covering:
   - `watchedRepos`: non-empty array of unique `owner/repo` strings;
   - `agentEvePath`: non-empty trimmed path string;
   - `allowedUsers`: non-empty array of valid GitHub usernames;
   - `pollIntervalSeconds`: finite integer in `5..3600`;
   - `factoryCommand`: non-empty `string[]` argv array;
   - missing file (`ENOENT`), invalid JSON, and schema failures returning actionable messages;
   - unknown keys rejected, with an explicit refusal for token-like keys (`githubToken`, `token`,
     `pat`, `secret`) directing users to `npm run setup`. (AC1)
4. **T4 — OS keychain store (`src/keychain.ts`, TDD: RED → GREEN).** Write failing unit tests in
   `tests/keychain.test.ts` first, then implement `SecretStore` and `createKeyringSecretStore`
   wrapping `@napi-rs/keyring` (`Entry`), returning `null` for missing entries, rejecting empty
   tokens on `setSecret`, and guaranteeing token values never appear in thrown errors. (AC2)
5. **T5 — GitHub `/user` verifier & `npm run setup` (`src/github-auth.ts`, `src/setup.ts`,
   `src/setup-cli.ts`, TDD: RED → GREEN).** Write failing unit tests in `tests/github-auth.test.ts`
   and `tests/setup.test.ts` first — including AC4 negative assertions proving synthetic canary
   tokens never appear in stdout, stderr, or thrown errors across success, `401`/`403`, network
   errors, and token-echoing error bodies — then implement `verifyGitHubToken`, `runSetup` (default
   verify-then-store via `DFD_GITHUB_TOKEN` or masked TTY prompt, plus `--verify` reading from the
   OS keychain), and thin `src/setup-cli.ts`. (AC2, AC3, AC4)
6. **T6 — `.env.example` & docs (plus AC5 doc-drift test).** Update `.env.example`
   (`DFD_CONFIG_PATH`, `DFD_GITHUB_TOKEN`); document every variable in `.env.example`, the
   `dark-factory-desktop.config.json` schema and example, OS keychain storage, and `npm run setup`
   in `README.md`; update `ARCHITECTURE.md` (`#4` → `implemented` and current file inventory); add a
   Vitest check in `tests/config.test.ts` asserting every `KEY=` in `.env.example` is documented in
   `README.md`; mark this plan's Status as `implemented`. (AC5)
7. **T7 — Verify.** Run `npm run lint`, `npm run typecheck`, `npm run format:check`, `npm test`,
   `npm run test:coverage`, `npm run cspell`, `npm run build`, and `npm run smoke` (confirming
   `@napi-rs/keyring` + Electron compatibility), plus a local Windows check of
   `npm run setup -- --verify`.

## Acceptance

| AC  | How it will be met                                                                                                                                                             |
| :-- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC1 | `src/config.ts` validates `watchedRepos`, `agentEvePath`, `allowedUsers`, `pollIntervalSeconds`, and `factoryCommand` in `dark-factory-desktop.config.json` with clear errors  |
| AC2 | `src/keychain.ts` stores/reads the GitHub token exclusively via `@napi-rs/keyring` (OS keychain); `src/config.ts` rejects plaintext token fields; `src/logger.ts` redacts logs |
| AC3 | `npm run setup` (`src/setup.ts` + `src/github-auth.ts`) checks the token against `GET https://api.github.com/user` and reports the authenticated login or actionable error     |
| AC4 | `tests/logger.test.ts` and `tests/setup.test.ts` assert that synthetic canary tokens never appear in captured stdout, stderr, or errors across success and failure paths       |
| AC5 | `.env.example` lists every supported env var (`DFD_CONFIG_PATH`, `DFD_GITHUB_TOKEN`), `README.md` documents each one, and a unit test asserts no undocumented var drifts in    |

## Non-goals

- No Factory runner invocation (`#5`), no GitHub polling adapter (`#6`), no local state store
  (`#7`), no polling scheduler (`#8`), no settings UI form inside Electron (`#9`), and no installer
  or packaging (`#12`).

## Risks

- **Headless Linux CI without `gnome-keyring`:** Unit tests inject a fake `SecretStore` so `npm test`
  never touches a live keyring daemon; on Linux desktops without Secret Service, `@napi-rs/keyring`
  falls back to kernel `keyutils` (in-memory only).
- **Electron native module packaging (`#12`):** `@napi-rs/keyring` ships platform-specific optional
  N-API binaries; `#12`'s `electron-builder` setup will need to include the target platform binary.
- **Interactive masked TTY prompts on Windows vs CI:** Masked stdin prompting varies across Windows
  terminals; supporting `DFD_GITHUB_TOKEN` for non-interactive runs and refusing cleanly when
  neither TTY nor env var is present avoids hanging in CI.
- **Secret-scanner false positives in MegaLinter:** Synthetic canary tokens in tests must be
  constructed dynamically (e.g. joining prefix + synthetic suffix at runtime) so Gitleaks/TruffleHog
  in MegaLinter do not flag test fixtures as leaked credentials.
