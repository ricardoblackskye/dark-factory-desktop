import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import type {
  FactoryRunMode,
  FactoryRunRequest,
  FactoryRunResult,
  FactoryRunner,
} from './factory-runner.js'
import { redactSecrets, type SafeLogger } from './logger.js'
import {
  classifyRunOutcome,
  formatNotification,
  type FactoryNotification,
  type FormatNotificationInput,
} from './notifications.js'
import type { IssueSource, PollResult } from './source.js'
import { dispatchEventIdempotently, type StateStore } from './state-store.js'

export const DEFAULT_POLL_INTERVAL_MS = 30_000
export const DEFAULT_MAX_BACKOFF_MS = 900_000

const DEFAULT_LOG_TAIL_BYTES = 16 * 1024

export type WatcherState =
  'idle' | 'running' | 'paused' | 'backing-off' | 'rate-limited' | 'stopped'

export interface RateLimitStatus {
  limited: boolean
  retryAfterMs: number | null
  resetAt: string | null
}

export interface WatcherStatus {
  state: WatcherState
  polling: boolean
  consecutiveErrors: number
  lastPollAt: string | null
  lastSuccessAt: string | null
  lastError: string | null
  nextPollAt: string | null
  rateLimit: RateLimitStatus
  activeRuns: number
}

export interface ComputeNextPollDelayOptions {
  baseIntervalMs: number
  consecutiveErrors: number
  maxBackoffMs?: number
  rateLimitRetryAfterMs?: number | null
}

export interface CreateWatcherOptions {
  source: IssueSource
  store: StateStore
  runner: FactoryRunner
  repos: readonly string[]
  pollIntervalMs?: number
  maxBackoffMs?: number
  logger?: SafeLogger
  now?: () => Date
  secrets?: Iterable<string>
  webBaseUrl?: string
  readLogTail?: (logPath: string) => string | undefined
}

export interface Watcher {
  start(): void
  pause(): void
  resume(): void
  stop(): void
  pollNow(): Promise<void>
  getStatus(): WatcherStatus
  onStatusChange(listener: (status: WatcherStatus) => void): () => void
  onNotification(listener: (notification: FactoryNotification) => void): () => void
  runNowForIssue(request: {
    repo: string
    issue: number
    mode?: FactoryRunMode
    replyBody?: string
  }): Promise<FactoryRunResult>
}

export function computeNextPollDelayMs(options: ComputeNextPollDelayOptions): number {
  const cap = Math.max(options.baseIntervalMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS)
  const errorDelay =
    options.consecutiveErrors > 0
      ? Math.min(cap, options.baseIntervalMs * 2 ** Math.min(options.consecutiveErrors, 30))
      : options.baseIntervalMs

  const rateLimitDelay =
    options.rateLimitRetryAfterMs != null && options.rateLimitRetryAfterMs > 0
      ? Math.max(options.baseIntervalMs, Math.ceil(options.rateLimitRetryAfterMs))
      : 0

  return Math.max(errorDelay, rateLimitDelay)
}

function defaultReadLogTail(logPath: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(logPath, 'r')
    const { size } = fstatSync(fd)
    if (size <= 0) {
      return ''
    }
    const bytesToRead = Math.min(size, DEFAULT_LOG_TAIL_BYTES)
    const offset = size - bytesToRead
    const buffer = Buffer.allocUnsafe(bytesToRead)
    const bytesRead = readSync(fd, buffer, 0, bytesToRead, offset)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function validateRepos(repos: readonly string[]): string[] {
  if (!Array.isArray(repos) || repos.length === 0) {
    throw new Error('repos must be a non-empty array of non-empty strings.')
  }

  const normalized: string[] = []
  for (let i = 0; i < repos.length; i += 1) {
    const repo = repos[i]
    if (typeof repo !== 'string' || repo.trim().length === 0) {
      throw new Error(`repos[${i}] must be a non-empty string.`)
    }
    normalized.push(repo.trim())
  }

  return normalized
}

export function createWatcher(options: CreateWatcherOptions): Watcher {
  const repos = validateRepos(options.repos)

  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  if (
    typeof pollIntervalMs !== 'number' ||
    !Number.isFinite(pollIntervalMs) ||
    pollIntervalMs <= 0
  ) {
    throw new Error('pollIntervalMs must be a finite number greater than 0.')
  }

  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS
  if (
    typeof maxBackoffMs !== 'number' ||
    !Number.isFinite(maxBackoffMs) ||
    maxBackoffMs < pollIntervalMs
  ) {
    throw new Error('maxBackoffMs must be a finite number greater than or equal to pollIntervalMs.')
  }

  const now = options.now ?? (() => new Date())
  const secrets = options.secrets ? [...options.secrets] : undefined
  const readLogTail = options.readLogTail ?? defaultReadLogTail

  let stopped = false
  let paused = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let inFlightPoll: Promise<void> | null = null
  const activeRuns = new Set<symbol>()
  const listeners = new Set<(status: WatcherStatus) => void>()
  const notificationListeners = new Set<(notification: FactoryNotification) => void>()

  const status: WatcherStatus = {
    state: 'idle',
    polling: false,
    consecutiveErrors: 0,
    lastPollAt: null,
    lastSuccessAt: null,
    lastError: null,
    nextPollAt: null,
    rateLimit: {
      limited: false,
      retryAfterMs: null,
      resetAt: null,
    },
    activeRuns: 0,
  }

  const cloneStatus = (): WatcherStatus => ({
    ...status,
    rateLimit: { ...status.rateLimit },
  })

  const emitStatus = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener(cloneStatus())
      } catch {
        // Isolate listener failures from the watcher loop.
      }
    }
  }

  const emitNotification = (notification: FactoryNotification): void => {
    for (const listener of [...notificationListeners]) {
      try {
        listener({ ...notification })
      } catch {
        // Isolate listener failures from the watcher loop.
      }
    }
  }

  const tryEmitNotification = (input: FormatNotificationInput): void => {
    try {
      emitNotification(formatNotification(input))
    } catch (error) {
      const message = formatRedactedError(error)
      options.logger?.error(`Failed to format notification: ${message}`)
    }
  }

  const safeReadLogTail = (logPath: string): string | undefined => {
    try {
      return readLogTail(logPath)
    } catch {
      return undefined
    }
  }

  const clearPendingTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const formatRedactedError = (error: unknown): string => {
    const raw = error instanceof Error ? error.message : String(error)
    return redactSecrets(raw, secrets)
  }

  const launchRun = (request: FactoryRunRequest): Promise<FactoryRunResult> => {
    let runPromise: Promise<FactoryRunResult>
    try {
      runPromise = options.runner.run(request)
    } catch (error) {
      const message = formatRedactedError(error)
      options.logger?.error(
        `Factory runner failed to start for ${request.repo}#${request.issue}: ${message}`,
      )
      const timestamp = now().toISOString()
      tryEmitNotification({
        kind: 'run-blocked',
        repo: request.repo,
        issue: request.issue,
        detail: message,
        dedupeKey: `run-error:${request.repo.toLowerCase()}#${request.issue}:${timestamp}`,
        timestamp,
        webBaseUrl: options.webBaseUrl,
        secrets,
      })
      return Promise.reject(error)
    }

    const runToken = Symbol('active-run')
    activeRuns.add(runToken)
    status.activeRuns = activeRuns.size
    emitStatus()

    return runPromise
      .then(
        (result) => {
          if (result.status === 'completed') {
            if (!result.ok) {
              const message = redactSecrets(
                `Factory run failed for ${result.repo}#${result.issue} (mode=${result.mode}, exitCode=${String(result.exitCode)}, signal=${result.signal ?? 'null'}, logPath=${result.logPath})`,
                secrets,
              )
              options.logger?.error(message)
            }
            const logContent = result.ok ? safeReadLogTail(result.logPath) : undefined
            const { kind, detail } = classifyRunOutcome(result, logContent)
            tryEmitNotification({
              kind,
              repo: result.repo,
              issue: result.issue,
              detail,
              dedupeKey: `run:${kind}:${result.repo.toLowerCase()}#${result.issue}:${result.logPath}`,
              timestamp: now().toISOString(),
              webBaseUrl: options.webBaseUrl,
              secrets,
            })
          }
          return result
        },
        (error: unknown) => {
          const message = formatRedactedError(error)
          options.logger?.error(
            `Factory runner failed for ${request.repo}#${request.issue}: ${message}`,
          )
          const timestamp = now().toISOString()
          tryEmitNotification({
            kind: 'run-blocked',
            repo: request.repo,
            issue: request.issue,
            detail: message,
            dedupeKey: `run-error:${request.repo.toLowerCase()}#${request.issue}:${timestamp}`,
            timestamp,
            webBaseUrl: options.webBaseUrl,
            secrets,
          })
          throw error
        },
      )
      .finally(() => {
        activeRuns.delete(runToken)
        status.activeRuns = activeRuns.size
        emitStatus()
      })
  }

  const runPollCycle = (): Promise<void> => {
    if (inFlightPoll !== null) {
      return inFlightPoll
    }

    const cyclePromise = (async () => {
      clearPendingTimer()
      status.polling = true
      status.nextPollAt = null
      emitStatus()

      let hadError = false
      let firstErrorMessage: string | null = null
      let maxRateLimitRetryAfterMs: number | null = null

      for (const repo of repos) {
        if (stopped || paused) {
          break
        }

        let pollResult: PollResult
        try {
          pollResult = await options.source.poll(repo)
        } catch (error) {
          const message = formatRedactedError(error)
          options.logger?.error(`Poll failed for ${repo}: ${message}`)
          hadError = true
          firstErrorMessage ??= message
          if (stopped || paused) {
            break
          }
          continue
        }

        if (stopped || paused) {
          break
        }

        if (pollResult.rateLimited === true) {
          const retryAfterMs = pollResult.retryAfterMs ?? pollIntervalMs
          maxRateLimitRetryAfterMs = Math.max(maxRateLimitRetryAfterMs ?? 0, retryAfterMs)
          break
        }

        for (const item of pollResult.notifications ?? []) {
          if (stopped || paused) {
            break
          }

          tryEmitNotification({
            kind: item.kind,
            repo: item.repo,
            issue: item.issue,
            detail: item.summary,
            dedupeKey: `source:${item.kind}:${item.repo.toLowerCase()}#${item.issue}:${item.commentId ?? item.timestamp}`,
            timestamp: item.timestamp,
            webBaseUrl: options.webBaseUrl,
            secrets,
          })
        }

        for (const event of pollResult.events) {
          if (stopped || paused) {
            break
          }

          if (options.store.hasHandled(event)) {
            continue
          }

          if (options.runner.isRunning(event.repo, event.issue)) {
            continue
          }

          const request: FactoryRunRequest =
            event.type === 'issue-labelled'
              ? { repo: event.repo, issue: event.issue, mode: 'start' }
              : {
                  repo: event.repo,
                  issue: event.issue,
                  mode: 'resume',
                  replyBody: event.body,
                }

          try {
            await dispatchEventIdempotently(options.store, event, async () => {
              void launchRun(request).catch(() => {})
            })
          } catch (error) {
            const message = formatRedactedError(error)
            options.logger?.error(
              `Failed to dispatch event for ${event.repo}#${event.issue}: ${message}`,
            )
            hadError = true
            firstErrorMessage ??= message
          }
        }
      }

      const finishedAt = now()
      status.lastPollAt = finishedAt.toISOString()

      if (hadError) {
        status.consecutiveErrors += 1
        status.lastError = firstErrorMessage
      } else {
        status.consecutiveErrors = 0
        status.lastError = null
        if (maxRateLimitRetryAfterMs === null) {
          status.lastSuccessAt = status.lastPollAt
        }
      }

      if (maxRateLimitRetryAfterMs !== null) {
        status.rateLimit = {
          limited: true,
          retryAfterMs: maxRateLimitRetryAfterMs,
          resetAt: new Date(finishedAt.getTime() + maxRateLimitRetryAfterMs).toISOString(),
        }
      } else {
        status.rateLimit = {
          limited: false,
          retryAfterMs: null,
          resetAt: null,
        }
      }

      status.polling = false

      if (stopped) {
        status.state = 'stopped'
        status.nextPollAt = null
      } else if (paused) {
        status.state = 'paused'
        status.nextPollAt = null
      } else {
        const delayMs = computeNextPollDelayMs({
          baseIntervalMs: pollIntervalMs,
          consecutiveErrors: status.consecutiveErrors,
          maxBackoffMs,
          rateLimitRetryAfterMs: maxRateLimitRetryAfterMs,
        })
        status.state =
          maxRateLimitRetryAfterMs !== null && !hadError
            ? 'rate-limited'
            : hadError
              ? 'backing-off'
              : 'running'
        status.nextPollAt = new Date(finishedAt.getTime() + delayMs).toISOString()
        timer = setTimeout(() => {
          timer = null
          void runPollCycle()
        }, delayMs)
      }

      emitStatus()
    })().finally(() => {
      inFlightPoll = null
    })

    inFlightPoll = cyclePromise
    return cyclePromise
  }

  const watcher: Watcher = {
    start(): void {
      if (
        status.state === 'running' ||
        status.state === 'backing-off' ||
        status.state === 'rate-limited'
      ) {
        return
      }
      if (status.state === 'paused') {
        watcher.resume()
        return
      }
      stopped = false
      paused = false
      status.state = 'running'
      emitStatus()
      void runPollCycle()
    },

    pause(): void {
      if (stopped || paused) {
        return
      }
      paused = true
      status.state = 'paused'
      clearPendingTimer()
      status.nextPollAt = null
      emitStatus()
    },

    resume(): void {
      if (stopped || !paused) {
        return
      }
      paused = false
      status.state = status.consecutiveErrors > 0 ? 'backing-off' : 'running'
      emitStatus()
      if (inFlightPoll === null) {
        void runPollCycle()
      }
    },

    stop(): void {
      if (stopped) {
        return
      }
      stopped = true
      paused = false
      status.state = 'stopped'
      clearPendingTimer()
      status.nextPollAt = null
      emitStatus()
    },

    pollNow(): Promise<void> {
      if (stopped) {
        return Promise.resolve()
      }
      if (inFlightPoll !== null) {
        return inFlightPoll
      }
      return runPollCycle()
    },

    getStatus(): WatcherStatus {
      return cloneStatus()
    },

    onStatusChange(listener: (status: WatcherStatus) => void): () => void {
      listeners.add(listener)
      let active = true
      return () => {
        if (!active) {
          return
        }
        active = false
        listeners.delete(listener)
      }
    },

    onNotification(listener: (notification: FactoryNotification) => void): () => void {
      notificationListeners.add(listener)
      let active = true
      return () => {
        if (!active) {
          return
        }
        active = false
        notificationListeners.delete(listener)
      }
    },

    runNowForIssue(input: {
      repo: string
      issue: number
      mode?: FactoryRunMode
      replyBody?: string
    }): Promise<FactoryRunResult> {
      const request: FactoryRunRequest = {
        repo: input.repo,
        issue: input.issue,
        mode: input.mode ?? 'start',
        ...(input.replyBody !== undefined ? { replyBody: input.replyBody } : {}),
      }
      return launchRun(request)
    },
  }

  return watcher
}
