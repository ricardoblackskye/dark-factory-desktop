# ADR 0002 — OS keychain credentials and config boundary

- **Date:** 2026-12-21
- **Status:** accepted
- **Issue:** #4

## Context

`dark-factory-desktop` needs a GitHub personal access token to poll watched repositories and read
issue comments, alongside non-secret local settings (`watchedRepos`, `agentEvePath`, `allowedUsers`,
`pollIntervalSeconds`, `factoryCommand`, and optional overrides).

Storing credentials carelessly in a desktop companion app creates two common failure modes:

- Users paste tokens into JSON config files or `.env` files that get synced, backed up, or
  accidentally committed to Git.
- Tokens leak into stdout, stderr, or crash logs when authentication or network calls fail.

We needed a clear security boundary separating non-secret configuration from OS-managed secrets,
plus early verification that a stored token is actually accepted by GitHub.

## Decision

We store the GitHub token exclusively in the operating system keychain via `@napi-rs/keyring`
(`src/keychain.ts`) under `service: dark-factory-desktop` and `account: github-token` (backed by
Windows Credential Manager, macOS Keychain, and Linux Secret Service), and keep all non-secret
settings in `dark-factory-desktop.config.json` (`src/config.ts`).

Specifically:

- **Strict config boundary:** `validateConfig` enforces an explicit allow-list of config fields and
  explicitly refuses plaintext secret keys (`githubToken`, `github_token`, `token`, `pat`, `secret`,
  `apiKey`, `api_key`, `password`, `credentials`) with an actionable error directing the user to
  `npm run setup`.
- **Token verification before save:** `npm run setup` (`src/setup.ts`, `src/github-auth.ts`)
  verifies the token against `GET /user` before writing it to the OS keychain, and `npm run setup --
--verify` re-validates the stored token without ever printing it.
- **Redacted logging everywhere:** `SafeLogger` and `redactSecrets` (`src/logger.ts`) scrub
  explicitly registered secret values and GitHub token patterns (`ghp_`, `gho_`, `ghu_`, `ghs_`,
  `ghr_`, `github_pat_`) from all log lines and keychain error messages.

## Alternatives considered

| Option                     | Why not                                                                                                                                    |
| :------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------- |
| Plaintext config file      | Easy to leak via backups, dotfiles sync, or accidental commits; violates the baseline security requirement to keep secrets out of configs. |
| `.env` file                | Still plaintext on disk, easy to copy or commit by mistake, and duplicates `agent-eve`'s own `.env.local` boundary.                        |
| Electron `safeStorage` API | Requires an active Electron `app` runtime even for headless CLI flows like `npm run setup` and `npm run setup -- --verify`.                |

## Consequences

- **Easier:**
  - Headless CLI commands (`npm run setup`, `npm run setup -- --verify`) and the Electron main
    process share the exact same `SecretStore` abstraction (`createKeyringSecretStore`).
  - Plaintext secrets in `dark-factory-desktop.config.json` fail fast with a clear remediation
    message.
  - Unit tests inject a fake `createEntry` implementation without touching the host OS keychain.
- **Harder / Must be handled:**
  - `@napi-rs/keyring` ships platform-specific native binaries, so packaging (`#12`) must bundle
    the right native addon per target OS.
  - Linux environments without a running Secret Service daemon (`libsecret` / D-Bus) surface a
    redacted keychain error and require a keyring service to be available.
