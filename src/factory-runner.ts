import { spawn } from 'node:child_process'
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
  type WriteStream,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AppConfig } from './config.js'
import { redactSecrets } from './logger.js'

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const JS_SCRIPT_EXTENSION_PATTERN = /\.(?:js|cjs|mjs)$/i

export class FactoryRunnerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FactoryRunnerError'
  }
}

export type FactoryRunMode = 'start' | 'resume'

export interface FactoryRunRequest {
  repo: string
  issue: number
  mode: FactoryRunMode
  replyBody?: string
  workspaceRoot?: string
  allowRemoteStore?: boolean
}

export interface NormalizedFactoryRunRequest {
  repo: string
  issue: number
  mode: FactoryRunMode
  replyBody?: string
  workspaceRoot?: string
  allowRemoteStore: boolean
}

export interface ResolveSpawnCommandOptions {
  platform?: NodeJS.Platform
  execPath?: string
  env?: NodeJS.ProcessEnv
  fileExists?: (filePath: string) => boolean
  isElectron?: boolean
}

export interface ResolvedSpawnCommand {
  command: string
  prefixArgs: string[]
  env?: Record<string, string>
}

function normalizeRepo(repo: string): string {
  const trimmed = typeof repo === 'string' ? repo.trim() : ''
  const [owner, repoName] = trimmed.split('/')
  if (
    !REPO_PATTERN.test(trimmed) ||
    owner === '.' ||
    owner === '..' ||
    repoName === '.' ||
    repoName === '..'
  ) {
    throw new FactoryRunnerError(
      `Invalid repository identifier "${trimmed}". Expected "owner/repo".`,
    )
  }

  return trimmed
}

function validateIssueNumber(issue: number): number {
  if (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue <= 0) {
    throw new FactoryRunnerError(
      `Invalid issue number "${String(issue)}". Expected a positive integer.`,
    )
  }

  return issue
}

export function validateRunRequest(request: FactoryRunRequest): NormalizedFactoryRunRequest {
  const repo = normalizeRepo(request.repo)
  const issue = validateIssueNumber(request.issue)

  if (request.mode !== 'start' && request.mode !== 'resume') {
    throw new FactoryRunnerError(
      `Invalid run mode "${String(request.mode)}". Expected "start" or "resume".`,
    )
  }

  if (request.mode === 'start' && request.replyBody !== undefined) {
    throw new FactoryRunnerError('replyBody is only valid for resume runs.')
  }

  let workspaceRoot: string | undefined
  if (request.workspaceRoot !== undefined) {
    if (typeof request.workspaceRoot !== 'string' || request.workspaceRoot.trim().length === 0) {
      throw new FactoryRunnerError('workspaceRoot must be a non-empty string when provided.')
    }
    workspaceRoot = request.workspaceRoot.trim()
  }

  return {
    repo,
    issue,
    mode: request.mode,
    ...(request.replyBody !== undefined ? { replyBody: request.replyBody } : {}),
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    allowRemoteStore: request.allowRemoteStore === true,
  }
}

export function validateAgentEvePath(
  agentEvePath: string,
  factoryCommand: readonly string[],
): void {
  if (typeof agentEvePath !== 'string' || agentEvePath.trim().length === 0) {
    throw new FactoryRunnerError('agentEvePath must be a non-empty string.')
  }

  const trimmed = agentEvePath.trim()
  let stats: Stats
  try {
    stats = statSync(trimmed)
  } catch (error) {
    const errno = error as NodeJS.ErrnoException
    if (errno.code === 'ENOENT') {
      throw new FactoryRunnerError(`agentEvePath "${trimmed}" does not exist`)
    }
    const message = error instanceof Error ? error.message : String(error)
    throw new FactoryRunnerError(`Failed to inspect agentEvePath "${trimmed}": ${message}`)
  }

  if (!stats.isDirectory()) {
    throw new FactoryRunnerError(`agentEvePath "${trimmed}" is not a directory`)
  }

  if (factoryCommand.includes('df:local-run')) {
    const invalidCheckoutMessage = `"${trimmed}" does not look like an agent-eve checkout (missing package.json or "df:local-run" script)`
    const packageJsonPath = path.join(trimmed, 'package.json')

    let parsed: unknown
    try {
      const content = readFileSync(packageJsonPath, 'utf8')
      parsed = JSON.parse(content)
    } catch {
      throw new FactoryRunnerError(invalidCheckoutMessage)
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new FactoryRunnerError(invalidCheckoutMessage)
    }

    const scripts = (parsed as Record<string, unknown>).scripts
    if (typeof scripts !== 'object' || scripts === null || Array.isArray(scripts)) {
      throw new FactoryRunnerError(invalidCheckoutMessage)
    }

    const localRunScript = (scripts as Record<string, unknown>)['df:local-run']
    if (typeof localRunScript !== 'string' || localRunScript.trim().length === 0) {
      throw new FactoryRunnerError(invalidCheckoutMessage)
    }
  }
}

export function buildFactoryArgs(
  factoryCommand: readonly string[],
  request: FactoryRunRequest,
  answerFilePath?: string,
): string[] {
  if (factoryCommand.length === 0) {
    throw new FactoryRunnerError('factoryCommand must be a non-empty array of non-empty strings.')
  }

  for (let i = 0; i < factoryCommand.length; i += 1) {
    if (typeof factoryCommand[i] !== 'string' || factoryCommand[i].trim().length === 0) {
      throw new FactoryRunnerError(`factoryCommand[${i}] must be a non-empty string.`)
    }
  }

  const normalized = validateRunRequest(request)

  let normalizedAnswerFilePath: string | undefined
  if (answerFilePath !== undefined) {
    if (normalized.mode !== 'resume') {
      throw new FactoryRunnerError('answerFilePath is only valid for resume runs.')
    }
    if (typeof answerFilePath !== 'string' || answerFilePath.trim().length === 0) {
      throw new FactoryRunnerError('answerFilePath must be a non-empty string when provided.')
    }
    normalizedAnswerFilePath = answerFilePath.trim()
  }

  return [
    ...factoryCommand.slice(1),
    '--repo',
    normalized.repo,
    '--issue',
    String(normalized.issue),
    ...(normalized.mode === 'resume' ? ['--resume'] : []),
    ...(normalized.mode === 'resume' && normalizedAnswerFilePath
      ? ['--answer-file', normalizedAnswerFilePath]
      : []),
    ...(normalized.workspaceRoot ? ['--workspace-root', normalized.workspaceRoot] : []),
    ...(normalized.allowRemoteStore ? ['--allow-remote-store'] : []),
  ]
}

function findNodeExeOnWindowsPath(
  env: NodeJS.ProcessEnv,
  fileExists: (filePath: string) => boolean,
): string | undefined {
  const rawPath = env.PATH ?? env.Path ?? ''
  for (const rawEntry of rawPath.split(';')) {
    const dir = rawEntry
      .trim()
      .replace(/^"+|"+$/g, '')
      .trim()
    if (dir.length === 0) {
      continue
    }
    const candidate = path.win32.join(dir, 'node.exe')
    if (fileExists(candidate)) {
      return candidate
    }
  }
  return undefined
}

export function resolveSpawnCommand(
  factoryCommand: readonly string[],
  options?: ResolveSpawnCommandOptions,
): ResolvedSpawnCommand {
  if (
    factoryCommand.length === 0 ||
    typeof factoryCommand[0] !== 'string' ||
    factoryCommand[0].trim().length === 0
  ) {
    throw new FactoryRunnerError('factoryCommand must start with a non-empty executable name.')
  }

  const platform = options?.platform ?? process.platform
  const execPath = options?.execPath ?? process.execPath
  const env = options?.env ?? process.env
  const fileExists = options?.fileExists ?? existsSync
  const isElectron = options?.isElectron ?? typeof process.versions.electron === 'string'

  const executable = factoryCommand[0]
  const lowerExecutable = executable.toLowerCase()

  if (platform === 'win32' && (lowerExecutable === 'npm' || lowerExecutable === 'npm.cmd')) {
    const npmExecPath = env.npm_execpath?.trim()
    const validNpmExecPath =
      npmExecPath && JS_SCRIPT_EXTENSION_PATTERN.test(npmExecPath) && fileExists(npmExecPath)
        ? npmExecPath
        : undefined

    if (isElectron) {
      const nodeExe = findNodeExeOnWindowsPath(env, fileExists)
      if (nodeExe !== undefined) {
        if (validNpmExecPath !== undefined) {
          return {
            command: nodeExe,
            prefixArgs: [validNpmExecPath, ...factoryCommand.slice(1)],
          }
        }

        const siblingNpmCli = path.win32.join(
          path.win32.dirname(nodeExe),
          'node_modules',
          'npm',
          'bin',
          'npm-cli.js',
        )
        if (fileExists(siblingNpmCli)) {
          return {
            command: nodeExe,
            prefixArgs: [siblingNpmCli, ...factoryCommand.slice(1)],
          }
        }
      }

      if (validNpmExecPath !== undefined) {
        return {
          command: execPath,
          prefixArgs: [validNpmExecPath, ...factoryCommand.slice(1)],
          env: { ELECTRON_RUN_AS_NODE: '1' },
        }
      }
    } else {
      if (validNpmExecPath !== undefined) {
        return {
          command: execPath,
          prefixArgs: [validNpmExecPath, ...factoryCommand.slice(1)],
        }
      }

      const siblingNpmCli = path.win32.join(
        path.win32.dirname(execPath),
        'node_modules',
        'npm',
        'bin',
        'npm-cli.js',
      )
      if (fileExists(siblingNpmCli)) {
        return {
          command: execPath,
          prefixArgs: [siblingNpmCli, ...factoryCommand.slice(1)],
        }
      }
    }
  }

  return {
    command: executable,
    prefixArgs: factoryCommand.slice(1),
  }
}

export function formatLogTimestamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-')
}

export function buildRunLogPath(
  logsDir: string,
  repo: string,
  issue: number,
  now: Date = new Date(),
): string {
  const normalizedRepo = normalizeRepo(repo)
  const normalizedIssue = validateIssueNumber(issue)
  const [owner, repoName] = normalizedRepo.split('/')
  return path.join(logsDir, owner, repoName, `${normalizedIssue}-${formatLogTimestamp(now)}.log`)
}

export interface FactoryRunCompletedResult {
  status: 'completed'
  ok: boolean
  exitCode: number | null
  signal: NodeJS.Signals | null
  logPath: string
  durationMs: number
  repo: string
  issue: number
  mode: FactoryRunMode
}

export interface FactoryRunBusyResult {
  status: 'busy'
  repo: string
  issue: number
  activeRunStartedAt: string
}

export type FactoryRunResult = FactoryRunCompletedResult | FactoryRunBusyResult

export type FactoryRunnerConfig = Pick<
  AppConfig,
  'agentEvePath' | 'factoryCommand' | 'workspaceRoot' | 'allowRemoteStore'
>

export interface FactoryRunnerOptions {
  config: FactoryRunnerConfig
  logsDir?: string
  tempRootDir?: string
  spawnImpl?: typeof spawn
  resolveSpawnCommand?: typeof resolveSpawnCommand
  now?: () => Date
  secrets?: Iterable<string>
}

export interface FactoryRunner {
  run(request: FactoryRunRequest): Promise<FactoryRunResult>
  isRunning(repo: string, issue: number): boolean
}

function buildRunKey(repo: string, issue: number): string {
  return `${repo.trim().toLowerCase()}#${issue}`
}

interface StreamLineWriter {
  push: (chunk: Buffer | string) => void
  flush: () => void
}

function createStreamLineWriter(writeLine: (line: string) => void): StreamLineWriter {
  let buffer = ''

  return {
    push(chunk: Buffer | string): void {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      buffer += text

      let newlineIndex = buffer.indexOf('\n')
      while (newlineIndex !== -1) {
        const completeLine = buffer.slice(0, newlineIndex + 1)
        buffer = buffer.slice(newlineIndex + 1)
        writeLine(completeLine)
        newlineIndex = buffer.indexOf('\n')
      }
    },
    flush(): void {
      if (buffer.length > 0) {
        const trailing = buffer
        buffer = ''
        writeLine(trailing)
      }
    },
  }
}

function closeWriteStream(stream: WriteStream): Promise<void> {
  if (stream.writableFinished || stream.destroyed) {
    return Promise.resolve()
  }

  return new Promise<void>((resolve) => {
    const done = (): void => {
      stream.off('finish', done)
      stream.off('close', done)
      stream.off('error', done)
      resolve()
    }
    stream.once('finish', done)
    stream.once('close', done)
    stream.once('error', done)
    stream.end()
  })
}

export function createFactoryRunner(options: FactoryRunnerOptions): FactoryRunner {
  const logsDir = options.logsDir ?? path.join(process.cwd(), 'logs')
  const tempRootDir = options.tempRootDir ?? os.tmpdir()
  const spawnImpl = options.spawnImpl ?? spawn
  const resolveSpawnCommandImpl = options.resolveSpawnCommand ?? resolveSpawnCommand
  const now = options.now ?? (() => new Date())
  const activeRuns = new Map<string, string>()

  return {
    isRunning(repo: string, issue: number): boolean {
      return activeRuns.has(buildRunKey(repo, issue))
    },

    async run(request: FactoryRunRequest): Promise<FactoryRunResult> {
      const mergedRequest: FactoryRunRequest = {
        ...request,
        workspaceRoot: request.workspaceRoot ?? options.config.workspaceRoot,
        allowRemoteStore: request.allowRemoteStore ?? options.config.allowRemoteStore ?? false,
      }

      const normalized = validateRunRequest(mergedRequest)
      validateAgentEvePath(options.config.agentEvePath, options.config.factoryCommand)
      const agentEvePath = options.config.agentEvePath.trim()
      const resolved = resolveSpawnCommandImpl(options.config.factoryCommand)

      const key = buildRunKey(normalized.repo, normalized.issue)
      const activeRunStartedAt = activeRuns.get(key)
      if (activeRunStartedAt !== undefined) {
        return {
          status: 'busy',
          repo: normalized.repo,
          issue: normalized.issue,
          activeRunStartedAt,
        }
      }

      const startedAt = now()
      activeRuns.set(key, startedAt.toISOString())

      let answerTempDir: string | undefined
      let answerFilePath: string | undefined
      let logStream: WriteStream | undefined
      let logStreamError: Error | undefined

      try {
        try {
          if (normalized.mode === 'resume' && normalized.replyBody !== undefined) {
            answerTempDir = mkdtempSync(path.join(tempRootDir, 'dfd-answer-'))
            if (process.platform !== 'win32') {
              chmodSync(answerTempDir, 0o700)
            }
            answerFilePath = path.join(answerTempDir, 'answer.txt')
            writeFileSync(answerFilePath, normalized.replyBody, {
              encoding: 'utf8',
              mode: 0o600,
            })
            if (process.platform !== 'win32') {
              chmodSync(answerFilePath, 0o600)
            }
          }

          const spawnArgs = buildFactoryArgs(
            [resolved.command, ...resolved.prefixArgs],
            normalized,
            answerFilePath,
          )

          const logPath = buildRunLogPath(logsDir, normalized.repo, normalized.issue, startedAt)
          mkdirSync(path.dirname(logPath), { recursive: true })
          logStream = createWriteStream(logPath, { encoding: 'utf8', flags: 'w', mode: 0o600 })
          if (process.platform !== 'win32') {
            logStream.once('open', () => {
              try {
                chmodSync(logPath, 0o600)
              } catch {
                // Best-effort tightening; stream mode 0o600 already requested
              }
            })
          }
          logStream.on('error', (error: Error) => {
            if (logStreamError === undefined) {
              logStreamError = error
            }
          })

          const writeLog = (text: string): void => {
            if (logStream !== undefined && logStreamError === undefined && !logStream.destroyed) {
              logStream.write(redactSecrets(text, options.secrets))
            }
          }

          const headerLines = [
            '=== Dark Factory Run Start ===',
            `startedAt: ${startedAt.toISOString()}`,
            `repo: ${normalized.repo}`,
            `issue: ${normalized.issue}`,
            `mode: ${normalized.mode}`,
            `cwd: ${agentEvePath}`,
            `command: ${resolved.command}`,
            `args: ${JSON.stringify(spawnArgs)}`,
            '==============================',
            '',
          ]
          writeLog(headerLines.join('\n'))

          const stdoutWriter = createStreamLineWriter(writeLog)
          const stderrWriter = createStreamLineWriter(writeLog)
          const flushStreamWriters = (): void => {
            stdoutWriter.flush()
            stderrWriter.flush()
          }

          const { exitCode, signal } = await new Promise<{
            exitCode: number | null
            signal: NodeJS.Signals | null
          }>((resolve, reject) => {
            let settled = false

            const rejectSpawnError = (error: unknown): void => {
              if (settled) {
                return
              }
              settled = true
              flushStreamWriters()
              const rawMessage = error instanceof Error ? error.message : String(error)
              const redactedMessage = redactSecrets(rawMessage, options.secrets)
              reject(
                new FactoryRunnerError(
                  `Failed to spawn factory runner for ${normalized.repo}#${normalized.issue}: ${redactedMessage}`,
                ),
              )
            }

            let child: ReturnType<typeof spawnImpl>
            try {
              child = spawnImpl(resolved.command, spawnArgs, {
                cwd: agentEvePath,
                stdio: ['ignore', 'pipe', 'pipe'],
                shell: false,
                ...(resolved.env !== undefined ? { env: { ...process.env, ...resolved.env } } : {}),
              })
            } catch (error) {
              rejectSpawnError(error)
              return
            }

            child.stdout?.setEncoding('utf8')
            child.stderr?.setEncoding('utf8')
            child.stdout?.on('data', stdoutWriter.push)
            child.stderr?.on('data', stderrWriter.push)
            child.stdout?.once('end', stdoutWriter.flush)
            child.stderr?.once('end', stderrWriter.flush)

            child.once('error', rejectSpawnError)

            child.once('close', (code: number | null, closeSignal: NodeJS.Signals | null) => {
              if (settled) {
                return
              }
              settled = true
              flushStreamWriters()
              resolve({ exitCode: code, signal: closeSignal })
            })
          })

          const finishedAt = now()
          const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime())

          const footerLines = [
            '',
            '=== Dark Factory Run End ===',
            `finishedAt: ${finishedAt.toISOString()}`,
            `durationMs: ${durationMs}`,
            `exitCode: ${exitCode === null ? 'null' : String(exitCode)}`,
            `signal: ${signal ?? 'null'}`,
            '============================',
            '',
          ]
          writeLog(footerLines.join('\n'))
          await closeWriteStream(logStream)
          logStream = undefined
          if (logStreamError !== undefined) {
            const redactedMessage = redactSecrets(logStreamError.message, options.secrets)
            throw new FactoryRunnerError(
              `Failed to write factory log for ${normalized.repo}#${normalized.issue}: ${redactedMessage}`,
            )
          }

          return {
            status: 'completed',
            ok: exitCode === 0 && signal === null,
            exitCode,
            signal,
            logPath,
            durationMs,
            repo: normalized.repo,
            issue: normalized.issue,
            mode: normalized.mode,
          }
        } finally {
          if (logStream !== undefined) {
            try {
              await closeWriteStream(logStream)
            } catch {
              // Best-effort cleanup; never mask primary error or skip temp-dir cleanup / lock release
            }
          }
          if (answerTempDir !== undefined) {
            try {
              rmSync(answerTempDir, {
                recursive: true,
                force: true,
                maxRetries: 5,
                retryDelay: 50,
              })
            } catch {
              // Best-effort cleanup; never mask primary error or skip lock release
            }
          }
        }
      } finally {
        activeRuns.delete(key)
      }
    },
  }
}
