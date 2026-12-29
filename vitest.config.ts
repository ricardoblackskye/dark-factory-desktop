import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'lcov', 'html'],
      reportsDirectory: 'coverage',
      // Product code the unit suite is expected to cover. `src/cli.ts`, `src/main.ts`, and
      // `src/setup-cli.ts` are thin entry points (Electron runtime is verified by `npm run smoke`;
      // setup logic is unit-tested in `src/setup.ts`).
      include: ['src/**/*.ts'],
      exclude: ['src/cli.ts', 'src/main.ts', 'src/setup-cli.ts', '**/*.test.ts'],
      thresholds: {
        statements: 85,
        branches: 80,
        functions: 85,
        lines: 85,
      },
      reportOnFailure: true,
    },
  },
})
