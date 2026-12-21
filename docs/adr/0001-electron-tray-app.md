# ADR 0001 — App shell choice (Electron)

- **Date:** 2026-12-21
- **Status:** accepted
- **Issue:** #3

## Context

`dark-factory-desktop` is a local desktop companion app that runs in the background to manage and
expose the local `agent-eve` runner. The application needs:

- A persistent system tray icon and menu for status and quick actions.
- A small settings window (planned in #9) for non-CLI configuration.
- Single-instance enforcement so duplicate launches focus the existing app instead of starting a
  second runner.
- Native "start at login" integration.
- Tight TypeScript/Node integration with the local `agent-eve` runner and tooling.

## Decision

On 2026-12-21, we chose **Electron + TypeScript** as the desktop application shell, structured as a
background tray application with a small settings window.

Electron provides a single TypeScript and Node.js toolchain shared with `agent-eve`, mature
cross-platform APIs (`Tray`, `BrowserWindow`, `app.setLoginItemSettings`,
`app.requestSingleInstanceLock`), and avoids introducing or maintaining a separate Rust toolchain for
a thin desktop shell.

## Alternatives considered

| Option            | Why not                                                                                                            |
| :---------------- | :----------------------------------------------------------------------------------------------------------------- |
| Tauri 2           | Requires a Rust toolchain/build pipeline and Rust-to-JS/TS IPC bridge for a thin shell that mostly runs Node/CLIs. |
| Plain Node daemon | Provides no native system tray icon, settings window, or OS notification UI, giving poorer desktop UX.             |

## Consequences

- **Easier:**
  - Single TypeScript codebase and dependency ecosystem shared across the shell and runner logic.
  - Built-in cross-platform APIs for tray icons, windows, single-instance locking, and login items.
  - Straightforward headless CI smoke testing on Linux via `xvfb`.
- **Harder / Must be handled:**
  - Larger runtime binary download and installer bundle size (~100 MB) and higher memory footprint
    than native or Tauri shells.
  - `app.setLoginItemSettings` is a no-op on Linux, requiring explicit `.desktop` autostart handling
    or documented platform limits if Linux login-item support is needed.
  - Packaging, code signing, and auto-update workflows will need to be configured via
    `electron-builder` in #12.
