#!/usr/bin/env node
/**
 * Thin CLI entry point for `npm run setup` (and `npm run setup -- --verify`).
 *
 * All core logic lives in `src/setup.ts` and is unit-tested in `tests/setup.test.ts`.
 */
import { verifyGitHubToken } from './github-auth.js'
import { createKeyringSecretStore } from './keychain.js'
import { createSafeLogger } from './logger.js'
import { runSetup } from './setup.js'

function promptMaskedToken(): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin
    const stderr = process.stderr

    stderr.write('GitHub personal access token: ')

    let buffer = ''
    let finished = false

    const cleanup = (): void => {
      if (finished) {
        return
      }
      finished = true
      stdin.off('data', onData)
      stdin.off('end', cancel)
      if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
        stdin.setRawMode(false)
      }
      stdin.pause()
    }

    const cancel = (): void => {
      if (finished) {
        return
      }
      cleanup()
      stderr.write('\n')
      reject(new Error('Setup cancelled.'))
    }

    const onData = (chunk: string | Buffer): void => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      for (const char of text) {
        if (char === '\u0003' || char === '\u0004') {
          cancel()
          return
        }
        if (char === '\r' || char === '\n') {
          cleanup()
          stderr.write('\n')
          resolve(buffer)
          return
        }
        if (char === '\u0008' || char === '\u007f') {
          if (buffer.length > 0) {
            buffer = buffer.slice(0, -1)
          }
          continue
        }
        if (char >= ' ') {
          buffer += char
        }
      }
    }

    if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
      stdin.setRawMode(true)
    }
    stdin.setEncoding('utf8')
    stdin.on('data', onData)
    stdin.once('end', cancel)
    stdin.resume()
  })
}

async function main(): Promise<void> {
  const logger = createSafeLogger()
  const store = createKeyringSecretStore()

  const result = await runSetup({
    argv: process.argv.slice(2),
    env: process.env,
    isTTY: Boolean(process.stdin.isTTY),
    promptToken: promptMaskedToken,
    store,
    verifyToken: verifyGitHubToken,
    logger,
  })

  process.exitCode = result.ok ? 0 : 1
}

void main()
