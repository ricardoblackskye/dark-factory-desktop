# Architecture

`dark-factory-desktop` is the local application that connects a local instance of the Dark Factory
(`agent-eve`) with the remote issue boards. This document is **the plan the repository is built
to**; the baseline (#2) ships only the identity module.

## The boundary

The app decides nothing. It notices what a human did and asks the Factory to act on it.

| dark-factory-desktop (this repo)                                                         | agent-eve (the brains)                                                                                                                                                                                 |
| :--------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| tray app, notifications, installer                                                       | `classifyPlanResponse` — approval allow-list, opt-in, fail-closed                                                                                                                                      |
| polling adapters (GitHub first; a `source` seam for Linear/Jira)                         | `decideDarkFactoryTrigger` — a comment is an answer, never a fresh run                                                                                                                                 |
| OS-keychain token, config, local state ("last handled comment id"), backoff              | the bot marker (`🤖 **Eve** (Dark Factory)`), `<!-- dark-factory:plan -->`, allowed users (`resolveTriggerAllowedUsers`), "only a `blocked` holder may be adopted", ledger idempotency on the reply id |
| calling the runner: `df:local-run -- --repo … --issue … [--resume --answer-file <file>]` | `classifyPlanResponse`, `runLocalRun`                                                                                                                                                                  |

## Components (planned)

| Component                                        | Issue | State   |
| :----------------------------------------------- | :---- | :------ |
| App shell (tray/daemon, single instance)         | #3    | planned |
| Configuration + OS-keychain token                | #4    | planned |
| Factory contract — invoke the `agent-eve` runner | #5    | planned |
| GitHub source adapter                            | #6    | planned |
| Local state store — idempotency on comment id    | #7    | planned |
| Watcher core — polling scheduler, backoff        | #8    | planned |
| Tray UI + notifications                          | #9    | planned |
| Test suite — fixtures, fake GitHub, end-to-end   | #10   | planned |

## Event flow

```text
GitHub issue board
  │  (issue labelled `dark-factory`, comment on `needs-answer`, …)
  ▼
source adapter (poll) ──► event { repo, issue, commentId, author, body, timestamp }
  │
  ▼
watcher core ──► dedupe on comment id (local state store)
  │
  ▼
Factory contract ──► npm run df:local-run -- --repo … --issue … [--resume --answer-file <file>]
  │
  ▼
agent-eve (classifies approval / revision, runs the step, writes the ledger)
```

## What the baseline contains

- `src/index.ts` — `APP_NAME`, `APP_VERSION`, `describeApp()`
- `src/cli.ts` — the entry point that prints the application identity
