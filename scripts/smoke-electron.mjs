import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import electronPath from 'electron'

const STARTUP_TIMEOUT_MS = 20_000
const SECOND_INSTANCE_EXIT_TIMEOUT_MS = 15_000
const SECOND_INSTANCE_SIGNAL_TIMEOUT_MS = 10_000
const SHUTDOWN_TIMEOUT_MS = 10_000

function spawnInstance(binary, args, stdinMode) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE

  const child = spawn(binary, args, { env, stdio: [stdinMode, 'pipe', 'pipe'] })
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

  instance.exitPromise = new Promise((resolve, reject) => {
    child.once('error', (err) => {
      instance.spawnError = err
      instance.exited = true
      reject(err)
    })
    child.once('exit', (code, signal) => {
      instance.exited = true
      instance.exitCode = code
      instance.exitSignal = signal
      resolve({ code, signal })
    })
  })
  instance.exitPromise.catch(() => {})

  return instance
}

function waitForStdout(instance, marker, timeoutMs, label) {
  if (instance.stdout.includes(marker)) {
    return Promise.resolve()
  }
  if (instance.spawnError) {
    return Promise.reject(instance.spawnError)
  }
  if (instance.exited) {
    return Promise.reject(
      new Error(
        `${label} exited early with code ${String(instance.exitCode)} before emitting ${marker}`,
      ),
    )
  }

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      instance.child.stdout.off('data', onData)
      instance.child.off('exit', onExit)
      instance.child.off('error', onError)
    }

    const onData = () => {
      if (instance.stdout.includes(marker)) {
        cleanup()
        resolve()
      }
    }

    const onExit = (code, signal) => {
      cleanup()
      if (instance.stdout.includes(marker)) {
        resolve()
        return
      }
      reject(
        new Error(
          `${label} exited early (code=${String(code)}, signal=${String(signal)}) before emitting ${marker}`,
        ),
      )
    }

    const onError = (err) => {
      cleanup()
      reject(err)
    }

    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label} to emit ${marker}`))
    }, timeoutMs)

    instance.child.stdout.on('data', onData)
    instance.child.once('exit', onExit)
    instance.child.once('error', onError)
  })
}

async function waitForExit(instance, timeoutMs, label) {
  let timer
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (instance.child.exitCode === null) {
        instance.child.kill()
      }
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label} to exit`))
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
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
    }
  }
}

async function run() {
  const binary = String(electronPath)
  const userDataDir = mkdtempSync(join(tmpdir(), 'df-desktop-smoke-'))
  const args = [
    `--user-data-dir=${userDataDir}`,
    ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-gpu'] : []),
    '.',
    '--smoke',
  ]

  let first = null
  let second = null

  try {
    first = spawnInstance(binary, args, 'ignore')
    await waitForStdout(first, 'SMOKE_READY', STARTUP_TIMEOUT_MS, 'instance 1')

    second = spawnInstance(binary, args, 'ignore')
    const secondExit = await waitForExit(second, SECOND_INSTANCE_EXIT_TIMEOUT_MS, 'instance 2')
    if (secondExit.code !== 0) {
      throw new Error(
        `Instance 2 exited with code ${String(secondExit.code)} (signal=${String(secondExit.signal)}), expected 0`,
      )
    }
    if (!second.stdout.includes('SMOKE_SECOND_INSTANCE_REFUSED')) {
      throw new Error('Instance 2 did not emit SMOKE_SECOND_INSTANCE_REFUSED')
    }

    await waitForStdout(
      first,
      'SMOKE_SECOND_INSTANCE',
      SECOND_INSTANCE_SIGNAL_TIMEOUT_MS,
      'instance 1',
    )

    writeFileSync(join(userDataDir, '.smoke-quit'), 'quit\n')

    const firstExit = await waitForExit(first, SHUTDOWN_TIMEOUT_MS, 'instance 1')
    if (firstExit.code !== 0) {
      throw new Error(
        `Instance 1 exited with code ${String(firstExit.code)} (signal=${String(firstExit.signal)}), expected 0`,
      )
    }

    console.log('Electron smoke test passed (tray ready, second instance refused).')
  } catch (err) {
    console.error(`Electron smoke test failed: ${err instanceof Error ? err.message : String(err)}`)
    if (first) {
      console.error('--- instance 1 stdout ---\n' + first.stdout)
      console.error('--- instance 1 stderr ---\n' + first.stderr)
    }
    if (second) {
      console.error('--- instance 2 stdout ---\n' + second.stdout)
      console.error('--- instance 2 stderr ---\n' + second.stderr)
    }
    process.exitCode = 1
  } finally {
    for (const instance of [second, first]) {
      if (instance && instance.child.exitCode === null) {
        instance.child.kill()
      }
    }
    await cleanupTempDir(userDataDir)
  }
}

await run()
