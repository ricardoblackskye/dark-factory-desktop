import type { ChildProcess, SpawnOptions, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'

export interface FakeFactorySpawnStep {
  exitCode?: number | null
  signal?: NodeJS.Signals | null
  stdout?: readonly string[]
  stderr?: readonly string[]
  spawnError?: Error
  delayMs?: number
}

export interface RecordedFactorySpawn {
  command: string
  args: string[]
  cwd: string | undefined
  env: NodeJS.ProcessEnv | undefined
  answerFilePath: string | null
  answerFileExistedDuringRun: boolean
  answerFileContentDuringRun: string | null
  answerFileModeDuringRun: number | null
}

export interface FakeFactorySpawn {
  spawn: typeof spawn
  readonly calls: readonly RecordedFactorySpawn[]
  enqueue(step: FakeFactorySpawnStep): void
  setDefaultStep(step: FakeFactorySpawnStep): void
  clearCalls(): void
}

function extractAnswerFilePath(args: readonly string[]): string | null {
  const flagIndex = args.indexOf('--answer-file')
  if (flagIndex === -1 || flagIndex + 1 >= args.length) {
    return null
  }
  return args[flagIndex + 1] ?? null
}

function normalizeCwd(cwd: SpawnOptions['cwd']): string | undefined {
  if (cwd === undefined) {
    return undefined
  }
  if (typeof cwd === 'string') {
    return cwd
  }
  return fileURLToPath(cwd)
}

export function createFakeFactorySpawn(defaultStep?: FakeFactorySpawnStep): FakeFactorySpawn {
  const calls: RecordedFactorySpawn[] = []
  const queue: FakeFactorySpawnStep[] = []
  let currentDefaultStep: FakeFactorySpawnStep = defaultStep ?? { exitCode: 0, signal: null }
  let nextPid = 10000

  const fakeSpawnImpl = (
    command: string,
    argsOrOptions?: readonly string[] | SpawnOptions,
    maybeOptions?: SpawnOptions,
  ): ChildProcess => {
    const args = Array.isArray(argsOrOptions) ? [...argsOrOptions] : []
    const options = Array.isArray(argsOrOptions)
      ? maybeOptions
      : (argsOrOptions as SpawnOptions | undefined)

    const answerFilePath = extractAnswerFilePath(args)
    let answerFileExistedDuringRun = false
    let answerFileContentDuringRun: string | null = null
    let answerFileModeDuringRun: number | null = null

    if (answerFilePath !== null) {
      answerFileExistedDuringRun = existsSync(answerFilePath)
      if (answerFileExistedDuringRun) {
        answerFileContentDuringRun = readFileSync(answerFilePath, 'utf8')
        if (process.platform !== 'win32') {
          answerFileModeDuringRun = statSync(answerFilePath).mode & 0o777
        }
      }
    }

    calls.push({
      command,
      args,
      cwd: normalizeCwd(options?.cwd),
      env: options?.env,
      answerFilePath,
      answerFileExistedDuringRun,
      answerFileContentDuringRun,
      answerFileModeDuringRun,
    })

    const step = queue.shift() ?? currentDefaultStep
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const child = Object.assign(new EventEmitter(), {
      stdin: null,
      stdout,
      stderr,
      pid: nextPid++,
    }) as unknown as ChildProcess

    const finish = (): void => {
      if (step.spawnError !== undefined) {
        stdout.end()
        stderr.end()
        child.emit('error', step.spawnError)
        return
      }

      for (const chunk of step.stdout ?? []) {
        stdout.write(chunk)
      }
      for (const chunk of step.stderr ?? []) {
        stderr.write(chunk)
      }
      stdout.end()
      stderr.end()

      const signal = step.signal ?? null
      const exitCode = signal ? null : (step.exitCode ?? 0)
      child.emit('close', exitCode, signal)
    }

    if (step.delayMs && step.delayMs > 0) {
      setTimeout(finish, step.delayMs)
    } else {
      queueMicrotask(finish)
    }

    return child
  }

  return {
    spawn: fakeSpawnImpl as unknown as typeof spawn,
    calls,
    enqueue(step: FakeFactorySpawnStep): void {
      queue.push(step)
    },
    setDefaultStep(step: FakeFactorySpawnStep): void {
      currentDefaultStep = step
    },
    clearCalls(): void {
      calls.length = 0
    },
  }
}
