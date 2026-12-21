# Testing

## Run the tests

```sh
npm test
npm run test:coverage
```

Tests live in `tests/` and are written with [Vitest](https://vitest.dev/). The baseline
(`tests/index.test.ts`) pins the application identity and checks that `APP_VERSION` stays in step
with `package.json`.

## The gate

- **Locally:** `.husky/pre-commit` runs `npm run lint` and `npm run typecheck`.
- **CI:** `.github/workflows/ci.yml` runs lint, typecheck, tests, cspell and build on every push
  and pull request.

## Standing rules

- **TDD:** a failing test first (RED), then the implementation (GREEN).
- **A plan per issue:** `.hermes/plans/YYYY-MM-DD_HHMM-<slug>.md`, committed on the feature branch.
- **Test with a fake GitHub:** #10 adds a fake GitHub server and fixture-based tests.
