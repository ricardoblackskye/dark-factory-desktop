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
      // Product code the unit suite is expected to cover. `src/cli.ts` and `src/main.ts` are thin
      // entry points (the Electron runtime entry point is verified by `npm run smoke`).
      include: ['src/**/*.ts'],
      exclude: ['src/cli.ts', 'src/main.ts', '**/*.test.ts'],
      reportOnFailure: true,
    },
  },
})
