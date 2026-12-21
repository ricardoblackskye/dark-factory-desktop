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
      // Product code the unit suite is expected to cover. `src/cli.ts` is a thin entry point.
      include: ['src/**/*.ts'],
      exclude: ['src/cli.ts', '**/*.test.ts'],
      reportOnFailure: true,
    },
  },
})
