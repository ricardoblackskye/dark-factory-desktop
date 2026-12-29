# Operator Runbook

Day-to-day setup, operations, and troubleshooting guide for running `dark-factory-desktop` alongside
a local `agent-eve` checkout.

## Prerequisites & first-time setup

1. **Runtime:** Install Node.js 24 or newer and npm 11 or newer.
2. **Local `agent-eve` checkout:** Ensure `agent-eve` is cloned locally with its dependencies
   installed and its `.env.local` configured (local file-based vs. sandbox/hosted store settings
   live exclusively in `agent-eve`'s `.env.local`).
3. **Install dependencies:**

   ```sh
   npm install
   ```

4. **Create `dark-factory-desktop.config.json`** in your OS app-config directory (see
   [File & credential locations](#file--credential-locations)):

   ```json
   {
     "watchedRepos": ["owner/repo"],
     "agentEvePath": "/path/to/agent-eve",
     "allowedUsers": ["your-github-login"],
     "pollIntervalSeconds": 30,
     "factoryCommand": ["npm", "run", "df:local-run", "--"]
   }
   ```

   Optional fields: `workspaceRoot`, `allowRemoteStore`, and `statePath`. Never put tokens or
   secrets in this file.

5. **Store and verify your GitHub token in the OS keychain:**

   ```sh
   npm run setup
   npm run setup -- --verify
   ```

   `npm run setup` prompts with masked input (or reads `DFD_GITHUB_TOKEN`), verifies the token
   against `GET /user`, and saves it to the OS keychain.

6. **Build and launch the tray app:**

   ```sh
   npm run build && npm start
   ```

## File & credential locations

| Artifact    | Override                                  | Windows                                                                               | macOS                                                                                            | Linux                                                                                                              |
| :---------- | :---------------------------------------- | :------------------------------------------------------------------------------------ | :----------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------- |
| Config file | `DFD_CONFIG_PATH`                         | `%APPDATA%\dark-factory-desktop\dark-factory-desktop.config.json`                     | `~/Library/Application Support/dark-factory-desktop/dark-factory-desktop.config.json`            | `$XDG_CONFIG_HOME/dark-factory-desktop/dark-factory-desktop.config.json` (fallback: `~/.config/...`)               |
| State store | `DFD_STATE_PATH` or `statePath` in config | `%APPDATA%\dark-factory-desktop\dark-factory-desktop.state.json`                      | `~/Library/Application Support/dark-factory-desktop/dark-factory-desktop.state.json`             | `$XDG_DATA_HOME/dark-factory-desktop/dark-factory-desktop.state.json` (fallback: `~/.local/share/...`)             |
| Run logs    | `DFD_LOGS_DIR`                            | `%APPDATA%\dark-factory-desktop\logs\<owner>\<repo>\<issue>-<timestamp>.log`          | `~/Library/Application Support/dark-factory-desktop/logs/<owner>/<repo>/<issue>-<timestamp>.log` | `$XDG_DATA_HOME/dark-factory-desktop/logs/<owner>/<repo>/<issue>-<timestamp>.log` (fallback: `~/.local/share/...`) |
| OS keychain | —                                         | Windows Credential Manager (`service: dark-factory-desktop`, `account: github-token`) | macOS Keychain (`service: dark-factory-desktop`, `account: github-token`)                        | Linux Secret Service (`service: dark-factory-desktop`, `account: github-token`)                                    |

## Day-to-day operations

### Tray status states

The system tray tooltip, tray menu, and Control Panel badge report the watcher's current state:

| Status           | Meaning                                                                                       |
| :--------------- | :-------------------------------------------------------------------------------------------- |
| `Running`        | Polling watched repositories on the configured interval (`pollIntervalSeconds`, default 30s). |
| `Paused`         | Polling paused by the operator; no new polls run until resumed.                               |
| `Backing off`    | Recovering from network or 5xx errors with exponential backoff (displays retry count).        |
| `Rate limited`   | GitHub returned `403`/`429`; polling waits until the reported reset window.                   |
| `Not configured` | Config file is missing/invalid, state store failed to load, or keychain token is missing.     |
| `Stopped`        | Watcher has been stopped (for example, during application shutdown).                          |

### Tray & Control Panel controls

- **`Pause watching` / `Resume watching`:** Pauses or immediately resumes the polling loop.
- **`Run now…`:** Opens and focuses the Control Panel's Run Now form to trigger a manual `start` or
  `resume` run for a specific `owner/repo` and issue number.
- **`Open logs`:** Opens the run logs directory (`DFD_LOGS_DIR` or OS app-data `logs`) in the
  system file manager.
- **`Open config`:** Opens `dark-factory-desktop.config.json` (or its parent directory if the file
  does not exist yet).
- **`Start at login`:** Toggles launching `dark-factory-desktop` when you sign in (supported on
  Windows and macOS; disabled on Linux).
- **OS notifications:** Native desktop notifications fire for **plan ready**, **run blocked**,
  **question**, and **done** outcomes. Clicking a notification validates the `https://` GitHub
  issue URL and opens the issue in your default browser.

## Troubleshooting playbooks

### 1. App shows `Not configured` or `ConfigError`

1. Click **Open config** (or check `DFD_CONFIG_PATH`) and confirm `dark-factory-desktop.config.json`
   exists and is valid JSON.
2. Verify all five required fields (`watchedRepos`, `agentEvePath`, `allowedUsers`,
   `pollIntervalSeconds` between `5` and `3600`, `factoryCommand`) match the schema.
3. Ensure no forbidden secret keys (`githubToken`, `github_token`, `token`, `pat`, `secret`,
   `apiKey`, `api_key`, `password`, `credentials`) appear in the config file — `loadConfig`
   intentionally rejects them.
4. Confirm the OS keychain token is present and valid:

   ```sh
   npm run setup -- --verify
   ```

5. Restart the app once the config and keychain entry are valid.

### 2. Corrupt state store (`StateStoreError`)

`dark-factory-desktop` intentionally refuses to overwrite a corrupt or malformed
`dark-factory-desktop.state.json` file so handled event history is never silently lost.

1. Locate the state file (check the startup log line `State store path: ...` or the table above).
2. Back up the corrupt file before editing it.
3. Inspect the JSON (expected root shape: `{ "version": 1, "issues": { ... } }`).
4. Either repair the JSON syntax/schema or remove the corrupt file so the app re-initializes a
   clean store on next start. `agent-eve`'s ledger remains the authoritative idempotency backstop,
   so re-initializing the local state file will not corrupt Factory runs.

### 3. Rate limited (`403`/`429`) or offline / 5xx (`Backing off`)

- **Rate limited:** When GitHub responds with `403` or `429`, the source adapter leaves polling
  cursors untouched so no events are dropped and pauses polling until `Retry-After` or
  `X-RateLimit-Reset`. Polling resumes automatically once the window passes.
- **Offline or 5xx:** The watcher catches poll errors without crashing, displays a redacted
  `Last error`, and backs off exponentially from `pollIntervalSeconds` (default `30s`) up to the
  `15m` (`900s`) cap. A clean poll resets the backoff immediately.
- If you hit GitHub rate limits frequently across many repositories, increase `pollIntervalSeconds`
  in `dark-factory-desktop.config.json` and restart the app.

### 4. Stuck or busy Factory run

- A per-`repo#issue` concurrency guard prevents duplicate local spawns while a run for that ticket
  is already active (manual `Run now…` attempts return a busy message and poll events wait without
  being marked handled).
- Click **Open logs** and inspect the latest redacted
  `logs/<owner>/<repo>/<issue>-<timestamp>.log` file to see where the run stopped or failed.
- If a prior run exited abnormally or left a claim behind, inspect `agent-eve`'s local claim/ledger
  state in `agentEvePath` before retrying.

### 5. Rotating or revoking the GitHub PAT

1. Generate the replacement GitHub personal access token and revoke the old one in GitHub settings.
2. Replace the OS keychain entry (verified against `GET /user` before saving):

   ```sh
   npm run setup
   npm run setup -- --verify
   ```

3. Restart `dark-factory-desktop` so the running watcher picks up the new token from the keychain.

### 6. Single-instance lock & Start at login

- **Single-instance lock:** `dark-factory-desktop` enforces a single running instance via
  `app.requestSingleInstanceLock()`. Launching a second instance exits immediately and brings the
  existing Control Panel window to the front.
- **Start at login:** Supported on Windows and macOS via Electron's login-item API. On Linux,
  Electron's login-item API is a no-op, so **Start at login** is intentionally disabled; use your
  desktop environment's autostart mechanism (for example, an XDG `.desktop` entry) if needed.

## Related documentation

- [README.md](../README.md) — project overview, quick start, and configuration reference
- [ARCHITECTURE.md](../ARCHITECTURE.md) — boundary with `agent-eve`, components, and event flow
- [TESTING.md](../TESTING.md) — unit, contract, E2E, smoke, and UI test suites
- [Architecture Decision Records](adr/README.md) — recorded architectural decisions
