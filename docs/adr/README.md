# Architecture Decision Records

Every decision that changes how the application is built or operated is recorded here as an ADR,
one file per record, numbered from `0001`.

| ADR                                                               | Title                                             | Status   |
| :---------------------------------------------------------------- | :------------------------------------------------ | :------- |
| [0001](0001-electron-tray-app.md)                                 | App shell choice (Electron vs Tauri)              | accepted |
| [0002](0002-os-keychain-credentials-and-config-boundary.md)       | OS keychain credentials and config boundary       | accepted |
| [0003](0003-subprocess-factory-contract-and-answer-file.md)       | Subprocess Factory contract and answer file       | accepted |
| [0004](0004-local-state-store-and-idempotency.md)                 | Local state store and idempotency                 | accepted |
| [0005](0005-local-http-fake-github-and-injected-spawn-testing.md) | Local HTTP fake GitHub and injected spawn testing | accepted |

## How to add one

1. Copy [template.md](template.md) to `NNNN-<short-title>.md` (the next number).
2. Fill in the sections: context, decision, alternatives, consequences.
3. Add a row to the table above.
4. Commit the ADR with the change that makes the decision.
