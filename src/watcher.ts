import type { FactoryRunRequest, FactoryRunResult, FactoryRunner } from './factory-runner.js'
import { redactSecrets, type SafeLogger } from './logger.js'
import type { IssueSource, PollResult } from './source.js'
import { dispatchEventIdempotently, type StateStore } from './state-store.js'

export const DEFAULT_POLL_INTERVAL_MS = 30_000
export const DEFAULT_MAX_BACKOFF_MS = 900_000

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
}

export interface Watcher {
  start(): void
  pause(): void
  resume(): void
  stop(): void
  pollNow(): Promise<void>
  getStatus(): WatcherStatus
  onStatusChange(listener: (status: WatcherStatus) => void): () => void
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

  let stopped = false
  let paused = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let inFlightPoll: Promise<void> | null = null
  const activeRunPromises = new Set<Promise<void>>()
  const listeners = new Set<(status: WatcherStatus) => void>()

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

  const launchRun = (request: FactoryRunRequest): void => {
    let runPromise: Promise<FactoryRunResult>
    try {
      runPromise = options.runner.run(request)
    } catch (error) {
      const message = formatRedactedError(error)
      options.logger?.error(
        `Factory runner failed to start for ${request.repo}#${request.issue}: ${message}`,
      )
      return
    }

    const tracked: Promise<void> = runPromise
      .then((result) => {
        if (result.status === 'completed' && !result.ok) {
          const message = redactSecrets(
            `Factory run failed for ${result.repo}#${result.issue} (mode=${result.mode}, exitCode=${String(result.exitCode)}, signal=${result.signal ?? 'null'}, logPath=${result.logPath})`,
            secrets,
          )
          options.logger?.error(message)
        }
      })
      .catch((error: unknown) => {
        const message = formatRedactedError(error)
        options.logger?.error(
          `Factory runner failed for ${request.repo}#${request.issue}: ${message}`,
        )
      })
      .finally(() => {
        activeRunPromises.delete(tracked)
        status.activeRuns = activeRunPromises.size
        emitStatus()
      })

    activeRunPromises.add(tracked)
    status.activeRuns = activeRunPromises.size
    emitStatus()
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
              launchRun(request)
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
  }

  return watcher
}
