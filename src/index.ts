/**
 * Dark Factory Desktop — public entry point.
 *
 * The baseline holds only the application identity. The app shell (see issue #3) and the
 * watcher (#4–#9) build on this.
 */

export const APP_NAME = 'dark-factory-desktop'

/** Kept in step with package.json by tests/index.test.ts. */
export const APP_VERSION = '0.1.0'

/** One line naming the application and its version (used by the CLI entry point). */
export function describeApp(): string {
  return `${APP_NAME} ${APP_VERSION}`
}
