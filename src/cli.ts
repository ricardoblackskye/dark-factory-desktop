#!/usr/bin/env node
/**
 * CLI entry point for the baseline.
 *
 * `npm run dev` runs this through tsx; `npm run build` compiles it to dist/cli.js.
 * The tray application lands in #3.
 */
import { APP_VERSION, describeApp } from './index.js'

const args = process.argv.slice(2)

if (args.includes('--version')) {
  console.log(APP_VERSION)
} else {
  console.log(describeApp())
}
