import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import electronPath from 'electron'

const UI_TEST_TIMEOUT_MS = 30_000

function parseCliArgs(argv) {
  let screenshotPath = null

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith('--screenshot=')) {
      const value = arg.slice('--screenshot='.length).trim()
      if (value.length > 0) {
        screenshotPath = resolve(value)
      }
    } else if (arg === '--screenshot') {
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) {
        const value = next.trim()
        if (value.length > 0) {
          screenshotPath = resolve(value)
        }
        i += 1
      }
    }
  }

  return { screenshotPath }
}

function spawnInstance(binary, args) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE

  const child = spawn(binary, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  const instance = {
    child,
    stdout: '',
    stderr: '',
    exited: false,
    exitCode: null,
    exitSignal: null,
    spawnError: null,
    exitPromise: null,
  }

  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')

  child.stdout.on('data', (chunk) => {
    instance.stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    instance.stderr += chunk
  })

  instance.exitPromise = new Promise((resolveExit, rejectExit) => {
    child.once('error', (err) => {
      instance.spawnError = err
      instance.exited = true
      rejectExit(err)
    })
    child.once('close', (code, signal) => {
      instance.exited = true
      instance.exitCode = code
      instance.exitSignal = signal
      resolveExit({ code, signal })
    })
  })
  instance.exitPromise.catch(() => {})

  return instance
}

async function waitForExit(instance, timeoutMs) {
  let timer
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (!instance.exited) {
        instance.child.kill()
      }
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for Electron UI test to exit`))
    }, timeoutMs)
  })

  try {
    return await Promise.race([instance.exitPromise, timeoutPromise])
  } finally {
    clearTimeout(timer)
  }
}

async function cleanupTempDir(dir) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch {
      if (attempt < 4) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 200))
      }
    }
  }
}

async function run() {
  const { screenshotPath } = parseCliArgs(process.argv.slice(2))
  const binary = String(electronPath)
  const userDataDir = mkdtempSync(join(tmpdir(), 'df-desktop-ui-test-'))
  const args = [
    `--user-data-dir=${userDataDir}`,
    ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-gpu'] : []),
    '.',
    '--ui-test',
    ...(screenshotPath ? [`--screenshot=${screenshotPath}`] : []),
  ]

  let instance = null

  try {
    instance = spawnInstance(binary, args)
    const exit = await waitForExit(instance, UI_TEST_TIMEOUT_MS)
    if (exit.code !== 0) {
      throw new Error(
        `Electron UI test exited with code ${String(exit.code)} (signal=${String(exit.signal)}), expected 0`,
      )
    }

    const requiredMarkers = [
      'UI_TEST_READY',
      'UI_TEST_DOM_VERIFIED',
      'UI_TEST_TOGGLE_PAUSE_VERIFIED',
      'UI_TEST_RUN_NOW_VERIFIED',
      'UI_TEST_RUN_NOW acme/widget#42 start',
      'UI_TEST_PASSED',
      ...(screenshotPath ? ['UI_TEST_SCREENSHOT_SAVED'] : []),
    ]

    const missingMarkers = requiredMarkers.filter((marker) => !instance.stdout.includes(marker))
    if (missingMarkers.length > 0) {
      throw new Error(`UI test output missing required marker(s): ${missingMarkers.join(', ')}`)
    }

    console.log('Electron UI test passed (Control Panel DOM, pause/resume, run-now IPC verified).')
  } catch (err) {
    console.error(`Electron UI test failed: ${err instanceof Error ? err.message : String(err)}`)
    if (instance) {
      console.error('--- electron stdout ---\n' + instance.stdout)
      console.error('--- electron stderr ---\n' + instance.stderr)
    }
    process.exitCode = 1
  } finally {
    if (instance && !instance.exited) {
      instance.child.kill()
    }
    await cleanupTempDir(userDataDir)
  }
}

await run()
