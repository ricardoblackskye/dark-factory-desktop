import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FactoryRunRequest, FactoryRunResult, FactoryRunner } from '../src/factory-runner.js'
import { GitHubSourceError } from '../src/github-source.js'
import { createSafeLogger, REDACTED } from '../src/logger.js'
import type { FactoryNotification } from '../src/notifications.js'
import type {
  CommentCreatedEvent,
  IssueLabelledEvent,
  IssueSource,
  PollResult,
  SourceEvent,
  SourceNotification,
} from '../src/source.js'
import { StateStoreError, type StateStore } from '../src/state-store.js'
import {
  computeNextPollDelayMs,
  createWatcher,
  DEFAULT_MAX_BACKOFF_MS,
  DEFAULT_POLL_INTERVAL_MS,
  type Watcher,
  type WatcherStatus,
} from '../src/watcher.js'

function createDeferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeIssueLabelledEvent(overrides: Partial<IssueLabelledEvent> = {}): IssueLabelledEvent {
  return {
    type: 'issue-labelled',
    label: 'dark-factory',
    repo: 'acme/app',
    issue: 42,
    commentId: null,
    author: 'alice',
    body: 'Please build this feature',
    timestamp: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function makeCommentCreatedEvent(
  overrides: Partial<CommentCreatedEvent> = {},
): CommentCreatedEvent {
  return {
    type: 'comment-created',
    repo: 'acme/app',
    issue: 42,
    commentId: '1001',
    author: 'alice',
    body: 'Use option B please',
    timestamp: '2026-01-01T00:05:00.000Z',
    ...overrides,
  }
}

function createMemoryStore(options?: { failMarkHandledWith?: Error }): StateStore & {
  handledKeys: Set<string>
} {
  const handledKeys = new Set<string>()
  const keyFor = (event: SourceEvent): string =>
    event.type === 'comment-created'
      ? `${event.repo.toLowerCase()}#${event.issue}:comment:${event.commentId}`
      : `${event.repo.toLowerCase()}#${event.issue}:start:${event.timestamp}`

  return {
    filePath: '/memory/state.json',
    handledKeys,
    getLastHandledCommentId: () => null,
    hasHandled(event: SourceEvent): boolean {
      return handledKeys.has(keyFor(event))
    },
    markHandled(event: SourceEvent): void {
      if (options?.failMarkHandledWith) {
        throw options.failMarkHandledWith
      }
      handledKeys.add(keyFor(event))
    },
  }
}

function createMockRunner(
  runImpl?: (request: FactoryRunRequest) => Promise<FactoryRunResult>,
): FactoryRunner & {
  requests: FactoryRunRequest[]
  runningKeys: Set<string>
} {
  const requests: FactoryRunRequest[] = []
  const runningKeys = new Set<string>()
  const keyFor = (repo: string, issue: number): string => `${repo.toLowerCase()}#${issue}`

  return {
    requests,
    runningKeys,
    isRunning(repo: string, issue: number): boolean {
      return runningKeys.has(keyFor(repo, issue))
    },
    run(request: FactoryRunRequest): Promise<FactoryRunResult> {
      requests.push(request)
      const key = keyFor(request.repo, request.issue)
      runningKeys.add(key)

      const promise = runImpl
        ? runImpl(request)
        : Promise.resolve<FactoryRunResult>({
            status: 'completed',
            ok: true,
            exitCode: 0,
            signal: null,
            logPath: '/logs/run.log',
            durationMs: 10,
            repo: request.repo,
            issue: request.issue,
            mode: request.mode,
          })

      return promise.finally(() => {
        runningKeys.delete(key)
      })
    },
  }
}

describe('computeNextPollDelayMs', () => {
  it('returns baseIntervalMs when there are no errors or rate limits', () => {
    expect(
      computeNextPollDelayMs({
        baseIntervalMs: 30_000,
        consecutiveErrors: 0,
      }),
    ).toBe(30_000)
  })

  it('applies exponential backoff for 1st, 2nd, and 3rd consecutive errors', () => {
    expect(computeNextPollDelayMs({ baseIntervalMs: 10_000, consecutiveErrors: 1 })).toBe(20_000)
    expect(computeNextPollDelayMs({ baseIntervalMs: 10_000, consecutiveErrors: 2 })).toBe(40_000)
    expect(computeNextPollDelayMs({ baseIntervalMs: 10_000, consecutiveErrors: 3 })).toBe(80_000)
  })

  it('caps error backoff at maxBackoffMs (and defaults to DEFAULT_MAX_BACKOFF_MS)', () => {
    expect(
      computeNextPollDelayMs({
        baseIntervalMs: 30_000,
        consecutiveErrors: 6,
      }),
    ).toBe(DEFAULT_MAX_BACKOFF_MS)

    expect(
      computeNextPollDelayMs({
        baseIntervalMs: 10_000,
        consecutiveErrors: 5,
        maxBackoffMs: 120_000,
      }),
    ).toBe(120_000)
  })

  it('handles huge consecutiveErrors counts safely without overflow', () => {
    const delay = computeNextPollDelayMs({
      baseIntervalMs: 30_000,
      consecutiveErrors: 10_000,
      maxBackoffMs: 300_000,
    })

    expect(Number.isFinite(delay)).toBe(true)
    expect(delay).toBe(300_000)
  })

  it('honors rateLimitRetryAfterMs even when greater than maxBackoffMs', () => {
    const delay = computeNextPollDelayMs({
      baseIntervalMs: 10_000,
      consecutiveErrors: 0,
      maxBackoffMs: 60_000,
      rateLimitRetryAfterMs: 120_000,
    })

    expect(delay).toBe(120_000)
  })

  it('floors small rateLimitRetryAfterMs at baseIntervalMs and rounds up fractional ms', () => {
    expect(
      computeNextPollDelayMs({
        baseIntervalMs: 30_000,
        consecutiveErrors: 0,
        rateLimitRetryAfterMs: 5_000,
      }),
    ).toBe(30_000)

    expect(
      computeNextPollDelayMs({
        baseIntervalMs: 10_000,
        consecutiveErrors: 0,
        rateLimitRetryAfterMs: 45_000.2,
      }),
    ).toBe(45_001)
  })
})

describe('createWatcher', () => {
  let activeWatchers: Watcher[] = []

  const track = (watcher: Watcher): Watcher => {
    activeWatchers.push(watcher)
    return watcher
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    activeWatchers = []
  })

  afterEach(() => {
    for (const watcher of activeWatchers) {
      watcher.stop()
    }
    activeWatchers = []
    vi.useRealTimers()
  })

  describe('constructor validation', () => {
    const makeDeps = () => ({
      source: { name: 'mock', poll: vi.fn(async () => ({ events: [] })) } satisfies IssueSource,
      store: createMemoryStore(),
      runner: createMockRunner(),
    })

    it('throws on empty repos array or blank repo entries', () => {
      const deps = makeDeps()
      expect(() => createWatcher({ ...deps, repos: [] })).toThrow(/repos/i)
      expect(() => createWatcher({ ...deps, repos: ['   '] })).toThrow(/repos/i)
      expect(() => createWatcher({ ...deps, repos: ['acme/app', ''] })).toThrow(/repos/i)
    })

    it('throws on invalid pollIntervalMs', () => {
      const deps = makeDeps()
      expect(() => createWatcher({ ...deps, repos: ['acme/app'], pollIntervalMs: 0 })).toThrow(
        /pollIntervalMs/i,
      )
      expect(() => createWatcher({ ...deps, repos: ['acme/app'], pollIntervalMs: -1000 })).toThrow(
        /pollIntervalMs/i,
      )
      expect(() =>
        createWatcher({ ...deps, repos: ['acme/app'], pollIntervalMs: Number.NaN }),
      ).toThrow(/pollIntervalMs/i)
      expect(() =>
        createWatcher({ ...deps, repos: ['acme/app'], pollIntervalMs: Number.POSITIVE_INFINITY }),
      ).toThrow(/pollIntervalMs/i)
    })

    it('throws on invalid maxBackoffMs', () => {
      const deps = makeDeps()
      expect(() =>
        createWatcher({
          ...deps,
          repos: ['acme/app'],
          pollIntervalMs: 10_000,
          maxBackoffMs: 5_000,
        }),
      ).toThrow(/maxBackoffMs/i)
      expect(() =>
        createWatcher({ ...deps, repos: ['acme/app'], maxBackoffMs: Number.NaN }),
      ).toThrow(/maxBackoffMs/i)
      expect(() =>
        createWatcher({ ...deps, repos: ['acme/app'], maxBackoffMs: Number.POSITIVE_INFINITY }),
      ).toThrow(/maxBackoffMs/i)
    })
  })

  describe('interval polling', () => {
    it('polls immediately on start and repeats at the default 30s interval', async () => {
      const poll = vi.fn(async (): Promise<PollResult> => ({ events: [] }))
      const watcher = track(
        createWatcher({
          source: { name: 'mock', poll },
          store: createMemoryStore(),
          runner: createMockRunner(),
          repos: [' acme/app '],
        }),
      )

      expect(watcher.getStatus().state).toBe('idle')

      watcher.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(poll).toHaveBeenCalledTimes(1)
      expect(poll).toHaveBeenCalledWith('acme/app')

      await vi.advanceTimersByTimeAsync(DEFAULT_POLL_INTERVAL_MS - 1)
      expect(poll).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1)
      expect(poll).toHaveBeenCalledTimes(2)
    })

    it('supports a custom pollIntervalMs', async () => {
      const poll = vi.fn(async (): Promise<PollResult> => ({ events: [] }))
      const watcher = track(
        createWatcher({
          source: { name: 'mock', poll },
          store: createMemoryStore(),
          runner: createMockRunner(),
          repos: ['acme/app'],
          pollIntervalMs: 5_000,
        }),
      )

      watcher.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(poll).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(5_000)
      expect(poll).toHaveBeenCalledTimes(2)

      await vi.advanceTimersByTimeAsync(5_000)
      expect(poll).toHaveBeenCalledTimes(3)
    })
  })

  describe('no-overlap guarantee', () => {
    it('never overlaps polls when a poll exceeds pollIntervalMs or pollNow() is called concurrently', async () => {
      const firstDeferred = createDeferred<PollResult>()
      let inFlightCount = 0
      let maxConcurrent = 0
      let callCount = 0

      const poll = vi.fn(async (): Promise<PollResult> => {
        callCount += 1
        inFlightCount += 1
        maxConcurrent = Math.max(maxConcurrent, inFlightCount)
        try {
          if (callCount === 1) {
            return await firstDeferred.promise
          }
          return { events: [] }
        } finally {
          inFlightCount -= 1
        }
      })

      const watcher = track(
        createWatcher({
          source: { name: 'mock', poll },
          store: createMemoryStore(),
          runner: createMockRunner(),
          repos: ['acme/app'],
          pollIntervalMs: 5_000,
        }),
      )

      watcher.start()
      expect(poll).toHaveBeenCalledTimes(1)
      expect(watcher.getStatus().polling).toBe(true)

      // Advance well beyond pollIntervalMs while first poll is still pending
      await vi.advanceTimersByTimeAsync(20_000)
      expect(poll).toHaveBeenCalledTimes(1)

      // Concurrent pollNow() calls share the in-flight poll
      const p1 = watcher.pollNow()
      const p2 = watcher.pollNow()
      expect(poll).toHaveBeenCalledTimes(1)

      // Finish first poll
      firstDeferred.resolve({ events: [] })
      await Promise.all([p1, p2])

      expect(watcher.getStatus().polling).toBe(false)
      expect(maxConcurrent).toBe(1)

      // Next poll fires after pollIntervalMs from completion
      await vi.advanceTimersByTimeAsync(4_999)
      expect(poll).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1)
      expect(poll).toHaveBeenCalledTimes(2)
      expect(maxConcurrent).toBe(1)
    })
  })

  describe('exponential backoff and offline recovery', () => {
    it('backs off exponentially on 5xx GitHubSourceError, caps at maxBackoffMs, and resets on recovery', async () => {
      let mode: 'error' | 'ok' = 'error'
      const poll = vi.fn(async (): Promise<PollResult> => {
        if (mode === 'error') {
          throw new GitHubSourceError('GitHub API returned HTTP 503. Service Unavailable', 503)
        }
        return { events: [] }
      })

      const watcher = track(
        createWatcher({
          source: { name: 'github', poll },
          store: createMemoryStore(),
          runner: createMockRunner(),
          repos: ['acme/app'],
          pollIntervalMs: 10_000,
          maxBackoffMs: 50_000,
        }),
      )

      watcher.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(poll).toHaveBeenCalledTimes(1)
      expect(watcher.getStatus()).toMatchObject({
        state: 'backing-off',
        consecutiveErrors: 1,
        lastError: 'GitHub API returned HTTP 503. Service Unavailable',
        lastSuccessAt: null,
      })

      // 1st error -> 20s delay
      await vi.advanceTimersByTimeAsync(19_999)
      expect(poll).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(poll).toHaveBeenCalledTimes(2)
      expect(watcher.getStatus().consecutiveErrors).toBe(2)

      // 2nd error -> 40s delay
      await vi.advanceTimersByTimeAsync(39_999)
      expect(poll).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(poll).toHaveBeenCalledTimes(3)
      expect(watcher.getStatus().consecutiveErrors).toBe(3)

      // 3rd error -> capped at 50s (instead of 80s)
      await vi.advanceTimersByTimeAsync(49_999)
      expect(poll).toHaveBeenCalledTimes(3)

      // Recover on next poll
      mode = 'ok'
      await vi.advanceTimersByTimeAsync(1)
      expect(poll).toHaveBeenCalledTimes(4)
      expect(watcher.getStatus()).toMatchObject({
        state: 'running',
        consecutiveErrors: 0,
        lastError: null,
      })
      expect(watcher.getStatus().lastSuccessAt).not.toBeNull()

      // Back to base interval (10s)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(poll).toHaveBeenCalledTimes(5)
    })

    it('survives offline network errors, redacts secrets in lastError, and resumes when online', async () => {
      const secretToken = ['ghp', 'secret1234567890'].join('_')
      const customSecret = 'my-super-secret-value'
      let online = false
      const poll = vi.fn(async (): Promise<PollResult> => {
        if (!online) {
          throw new TypeError(`fetch failed for token=${secretToken} key=${customSecret}`)
        }
        return { events: [] }
      })

      const errorLogs: string[] = []
      const logger = createSafeLogger({
        writeInfo: () => {},
        writeError: (line) => errorLogs.push(line),
        secrets: [customSecret],
      })

      const watcher = track(
        createWatcher({
          source: { name: 'github', poll },
          store: createMemoryStore(),
          runner: createMockRunner(),
          repos: ['acme/app'],
          pollIntervalMs: 5_000,
          maxBackoffMs: 20_000,
          logger,
          secrets: [customSecret],
        }),
      )

      const statuses: WatcherStatus[] = []
      watcher.onStatusChange((status) => statuses.push(status))

      watcher.start()
      await vi.advanceTimersByTimeAsync(0)

      const errStatus = watcher.getStatus()
      expect(errStatus.state).toBe('backing-off')
      expect(errStatus.consecutiveErrors).toBe(1)
      expect(errStatus.lastError).toContain(REDACTED)
      expect(errStatus.lastError).not.toContain(secretToken)
      expect(errStatus.lastError).not.toContain(customSecret)
      expect(errorLogs[0]).not.toContain(secretToken)
      expect(errorLogs[0]).not.toContain(customSecret)
      expect(
        statuses.some((s) => s.state === 'backing-off' && s.lastError === errStatus.lastError),
      ).toBe(true)

      // Still offline on 2nd attempt (10s later)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(poll).toHaveBeenCalledTimes(2)
      expect(watcher.getStatus().consecutiveErrors).toBe(2)

      // Network returns before 3rd attempt (20s later)
      online = true
      await vi.advanceTimersByTimeAsync(20_000)
      expect(poll).toHaveBeenCalledTimes(3)
      expect(watcher.getStatus()).toMatchObject({
        state: 'running',
        consecutiveErrors: 0,
        lastError: null,
      })

      // Resumes normal 5s polling
      await vi.advanceTimersByTimeAsync(5_000)
      expect(poll).toHaveBeenCalledTimes(4)
    })
  })

  describe('rate-limit handling', () => {
    it('delays next poll by retryAfterMs, stops polling remaining repos, exposes rateLimit status, and clears on clean poll', async () => {
      let rateLimited = true
      const poll = vi.fn(async (repo: string): Promise<PollResult> => {
        if (rateLimited && repo === 'acme/repo-a') {
          return { events: [], rateLimited: true, retryAfterMs: 120_000 }
        }
        return { events: [] }
      })

      const watcher = track(
        createWatcher({
          source: { name: 'github', poll },
          store: createMemoryStore(),
          runner: createMockRunner(),
          repos: ['acme/repo-a', 'acme/repo-b'],
          pollIntervalMs: 10_000,
          maxBackoffMs: 60_000,
        }),
      )

      watcher.start()
      await vi.advanceTimersByTimeAsync(0)

      // Broke out after repo-a rate limit; repo-b not polled
      expect(poll).toHaveBeenCalledTimes(1)
      expect(poll).toHaveBeenCalledWith('acme/repo-a')

      const rlStatus = watcher.getStatus()
      expect(rlStatus.state).toBe('rate-limited')
      expect(rlStatus.consecutiveErrors).toBe(0)
      expect(rlStatus.lastSuccessAt).toBeNull()
      expect(rlStatus.rateLimit).toEqual({
        limited: true,
        retryAfterMs: 120_000,
        resetAt: '2026-01-01T00:02:00.000Z',
      })
      expect(rlStatus.nextPollAt).toBe('2026-01-01T00:02:00.000Z')

      // Does not poll before 120s
      await vi.advanceTimersByTimeAsync(119_999)
      expect(poll).toHaveBeenCalledTimes(1)

      // Next poll succeeds cleanly
      rateLimited = false
      await vi.advanceTimersByTimeAsync(1)
      expect(poll).toHaveBeenCalledTimes(3) // repo-a and repo-b
      expect(poll).toHaveBeenNthCalledWith(2, 'acme/repo-a')
      expect(poll).toHaveBeenNthCalledWith(3, 'acme/repo-b')

      const cleanStatus = watcher.getStatus()
      expect(cleanStatus.state).toBe('running')
      expect(cleanStatus.rateLimit).toEqual({
        limited: false,
        retryAfterMs: null,
        resetAt: null,
      })
      expect(cleanStatus.lastSuccessAt).toBe('2026-01-01T00:02:00.000Z')
    })
  })

  describe('lifecycle: pause, resume, stop, and status listeners', () => {
    it('pauses scheduled timers, prevents mid-poll rescheduling, resumes polling, and stops cleanly', async () => {
      const midPollDeferred = createDeferred<PollResult>()
      let callCount = 0
      const poll = vi.fn(async (): Promise<PollResult> => {
        callCount += 1
        if (callCount === 2) {
          return midPollDeferred.promise
        }
        return { events: [] }
      })

      const watcher = track(
        createWatcher({
          source: { name: 'mock', poll },
          store: createMemoryStore(),
          runner: createMockRunner(),
          repos: ['acme/app'],
          pollIntervalMs: 5_000,
        }),
      )

      watcher.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(poll).toHaveBeenCalledTimes(1)

      // Pause cancels scheduled timer
      watcher.pause()
      expect(watcher.getStatus().state).toBe('paused')
      expect(watcher.getStatus().nextPollAt).toBeNull()

      await vi.advanceTimersByTimeAsync(30_000)
      expect(poll).toHaveBeenCalledTimes(1)

      // Resume triggers poll #2 immediately
      watcher.resume()
      expect(poll).toHaveBeenCalledTimes(2)
      expect(watcher.getStatus().polling).toBe(true)

      // Pause while poll #2 is mid-flight
      watcher.pause()
      midPollDeferred.resolve({ events: [] })
      await vi.advanceTimersByTimeAsync(0)

      expect(watcher.getStatus().state).toBe('paused')
      expect(watcher.getStatus().nextPollAt).toBeNull()

      // Must NOT reschedule after mid-poll pause
      await vi.advanceTimersByTimeAsync(30_000)
      expect(poll).toHaveBeenCalledTimes(2)

      // start() while paused delegates to resume()
      watcher.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(poll).toHaveBeenCalledTimes(3)
      expect(watcher.getStatus().state).toBe('running')

      // stop() halts all future polls and makes pollNow() a no-op
      watcher.stop()
      expect(watcher.getStatus().state).toBe('stopped')
      expect(watcher.getStatus().nextPollAt).toBeNull()

      await watcher.pollNow()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(poll).toHaveBeenCalledTimes(3)
    })

    it('does not dispatch events or poll remaining repos when paused mid-poll, leaving events available after resume', async () => {
      const repo1Deferred = createDeferred<PollResult>()
      const event = makeIssueLabelledEvent({ repo: 'acme/repo-a', issue: 101 })
      let repo1Calls = 0
      const poll = vi.fn(async (repo: string): Promise<PollResult> => {
        if (repo === 'acme/repo-a') {
          repo1Calls += 1
          if (repo1Calls === 1) {
            return repo1Deferred.promise
          }
          return { events: [event] }
        }
        return { events: [] }
      })

      const store = createMemoryStore()
      const markHandledSpy = vi.spyOn(store, 'markHandled')
      const runner = createMockRunner()

      const watcher = track(
        createWatcher({
          source: { name: 'github', poll },
          store,
          runner,
          repos: ['acme/repo-a', 'acme/repo-b'],
          pollIntervalMs: 5_000,
        }),
      )

      watcher.start()
      expect(poll).toHaveBeenCalledTimes(1)
      expect(poll).toHaveBeenCalledWith('acme/repo-a')

      // Pause while repo-a poll is still pending
      watcher.pause()
      repo1Deferred.resolve({ events: [event] })
      await vi.advanceTimersByTimeAsync(0)

      // repo-b must NOT be polled, runner must NOT run, store must NOT mark handled
      expect(poll).toHaveBeenCalledTimes(1)
      expect(runner.requests).toHaveLength(0)
      expect(markHandledSpy).not.toHaveBeenCalled()
      expect(store.hasHandled(event)).toBe(false)
      expect(watcher.getStatus().state).toBe('paused')
      expect(watcher.getStatus().nextPollAt).toBeNull()

      // Resuming polls again and dispatches the still-unhandled event
      watcher.resume()
      await vi.advanceTimersByTimeAsync(0)

      expect(poll).toHaveBeenCalledTimes(3)
      expect(poll).toHaveBeenNthCalledWith(2, 'acme/repo-a')
      expect(poll).toHaveBeenNthCalledWith(3, 'acme/repo-b')
      expect(runner.requests).toEqual([{ repo: 'acme/repo-a', issue: 101, mode: 'start' }])
      expect(store.hasHandled(event)).toBe(true)
    })

    it('does not dispatch events, poll remaining repos, or schedule a timer when stopped mid-poll', async () => {
      const repo1Deferred = createDeferred<PollResult>()
      const event = makeIssueLabelledEvent({ repo: 'acme/repo-a', issue: 202 })
      const poll = vi.fn(async (repo: string): Promise<PollResult> => {
        if (repo === 'acme/repo-a') {
          return repo1Deferred.promise
        }
        return { events: [] }
      })

      const store = createMemoryStore()
      const runner = createMockRunner()

      const watcher = track(
        createWatcher({
          source: { name: 'github', poll },
          store,
          runner,
          repos: ['acme/repo-a', 'acme/repo-b'],
          pollIntervalMs: 5_000,
        }),
      )

      watcher.start()
      expect(poll).toHaveBeenCalledTimes(1)
      expect(poll).toHaveBeenCalledWith('acme/repo-a')

      // Stop while repo-a poll is still pending
      watcher.stop()
      repo1Deferred.resolve({ events: [event] })
      await vi.advanceTimersByTimeAsync(0)

      expect(poll).toHaveBeenCalledTimes(1)
      expect(runner.requests).toHaveLength(0)
      expect(store.hasHandled(event)).toBe(false)
      expect(watcher.getStatus().state).toBe('stopped')
      expect(watcher.getStatus().nextPollAt).toBeNull()

      // No timer should have been scheduled
      await vi.advanceTimersByTimeAsync(60_000)
      expect(poll).toHaveBeenCalledTimes(1)
    })

    it('delivers cloned status snapshots, isolates listener errors, and supports idempotent unsubscribe', async () => {
      const poll = vi.fn(async (): Promise<PollResult> => ({ events: [] }))
      const watcher = track(
        createWatcher({
          source: { name: 'mock', poll },
          store: createMemoryStore(),
          runner: createMockRunner(),
          repos: ['acme/app'],
          pollIntervalMs: 5_000,
        }),
      )

      const received: WatcherStatus[] = []
      watcher.onStatusChange(() => {
        throw new Error('listener boom')
      })
      const unsubscribe = watcher.onStatusChange((status) => {
        received.push(status)
        // Mutating snapshot must not affect internal state
        status.rateLimit.limited = true
      })

      watcher.start()
      await vi.advanceTimersByTimeAsync(0)

      expect(received.length).toBeGreaterThan(0)
      expect(watcher.getStatus().rateLimit.limited).toBe(false)

      const countBeforeUnsubscribe = received.length
      unsubscribe()
      unsubscribe() // idempotent

      watcher.pause()
      expect(received.length).toBe(countBeforeUnsubscribe)
    })
  })

  describe('event dispatch, deduplication, busy runner, non-blocking execution, and error handling', () => {
    it('dispatches issue-labelled as start and comment-created as resume with replyBody, deduplicating via StateStore', async () => {
      const startEvent = makeIssueLabelledEvent({ issue: 10 })
      const resumeEvent = makeCommentCreatedEvent({ issue: 11, commentId: '500', body: 'Ship it' })

      const poll = vi.fn(async (): Promise<PollResult> => ({
        events: [startEvent, resumeEvent],
      }))
      const store = createMemoryStore()
      const runner = createMockRunner()

      const watcher = track(
        createWatcher({
          source: { name: 'github', poll },
          store,
          runner,
          repos: ['acme/app'],
          pollIntervalMs: 5_000,
        }),
      )

      watcher.start()
      await vi.advanceTimersByTimeAsync(0)

      expect(runner.requests).toEqual([
        { repo: 'acme/app', issue: 10, mode: 'start' },
        { repo: 'acme/app', issue: 11, mode: 'resume', replyBody: 'Ship it' },
      ])

      // Second poll returns the same events -> deduplicated by StateStore
      await vi.advanceTimersByTimeAsync(5_000)
      expect(poll).toHaveBeenCalledTimes(2)
      expect(runner.requests).toHaveLength(2)
    })

    it('skips busy runner WITHOUT marking event handled so it dispatches once runner is free', async () => {
      const event = makeCommentCreatedEvent({ issue: 42, commentId: '777', body: 'Proceed' })
      const poll = vi.fn(async (): Promise<PollResult> => ({ events: [event] }))
      const store = createMemoryStore()
      const runner = createMockRunner()

      // Simulate runner already busy on acme/app#42
      runner.runningKeys.add('acme/app#42')

      const watcher = track(
        createWatcher({
          source: { name: 'github', poll },
          store,
          runner,
          repos: ['acme/app'],
          pollIntervalMs: 5_000,
        }),
      )

      watcher.start()
      await vi.advanceTimersByTimeAsync(0)

      expect(runner.requests).toHaveLength(0)
      expect(store.hasHandled(event)).toBe(false)

      // Runner becomes free before next poll
      runner.runningKeys.delete('acme/app#42')
      await vi.advanceTimersByTimeAsync(5_000)

      expect(runner.requests).toEqual([
        { repo: 'acme/app', issue: 42, mode: 'resume', replyBody: 'Proceed' },
      ])
      expect(store.hasHandled(event)).toBe(true)
    })

    it('runs factory without blocking so slow runs do not stall subsequent polls and updates activeRuns', async () => {
      const runDeferred = createDeferred<FactoryRunResult>()
      const event = makeIssueLabelledEvent({ issue: 99 })
      let pollCount = 0
      const poll = vi.fn(async (): Promise<PollResult> => {
        pollCount += 1
        return { events: pollCount === 1 ? [event] : [] }
      })
      const runner = createMockRunner(() => runDeferred.promise)

      const watcher = track(
        createWatcher({
          source: { name: 'github', poll },
          store: createMemoryStore(),
          runner,
          repos: ['acme/app'],
          pollIntervalMs: 5_000,
        }),
      )

      watcher.start()
      await vi.advanceTimersByTimeAsync(0)

      expect(watcher.getStatus().polling).toBe(false)
      expect(watcher.getStatus().activeRuns).toBe(1)

      // Subsequent poll executes while run is still in progress
      await vi.advanceTimersByTimeAsync(5_000)
      expect(poll).toHaveBeenCalledTimes(2)
      expect(watcher.getStatus().activeRuns).toBe(1)

      // Complete run -> activeRuns decrements to 0
      runDeferred.resolve({
        status: 'completed',
        ok: true,
        exitCode: 0,
        signal: null,
        logPath: '/logs/99.log',
        durationMs: 6_000,
        repo: 'acme/app',
        issue: 99,
        mode: 'start',
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(watcher.getStatus().activeRuns).toBe(0)
    })

    it('catches and redacts runner rejections, non-ok runs, and StateStoreError without crashing', async () => {
      const token = ['ghp', 'secret1234567890'].join('_')
      const customSecret = 'runner-secret-xyz'
      const errorLogs: string[] = []
      const logger = createSafeLogger({
        writeInfo: () => {},
        writeError: (line) => errorLogs.push(line),
        secrets: [customSecret],
      })

      // 1) Runner rejection + non-ok completed run
      const rejectEvent = makeIssueLabelledEvent({ issue: 1 })
      const nonOkEvent = makeIssueLabelledEvent({ issue: 2 })
      const poll = vi.fn(async (): Promise<PollResult> => ({
        events: [rejectEvent, nonOkEvent],
      }))
      const runner = createMockRunner((req) => {
        if (req.issue === 1) {
          return Promise.reject(new Error(`spawn failed token=${token} key=${customSecret}`))
        }
        return Promise.resolve({
          status: 'completed',
          ok: false,
          exitCode: 1,
          signal: null,
          logPath: `/logs/${customSecret}.log`,
          durationMs: 25,
          repo: req.repo,
          issue: req.issue,
          mode: req.mode,
        })
      })

      const watcher = track(
        createWatcher({
          source: { name: 'github', poll },
          store: createMemoryStore(),
          runner,
          repos: ['acme/app'],
          pollIntervalMs: 5_000,
          logger,
          secrets: [customSecret],
        }),
      )

      watcher.start()
      await vi.advanceTimersByTimeAsync(0)

      expect(watcher.getStatus().activeRuns).toBe(0)
      expect(errorLogs.length).toBe(2)
      for (const line of errorLogs) {
        expect(line).not.toContain(token)
        expect(line).not.toContain(customSecret)
      }

      // 2) StateStoreError during markHandled
      const storeErrorLogs: string[] = []
      const storeLogger = createSafeLogger({
        writeInfo: () => {},
        writeError: (line) => storeErrorLogs.push(line),
        secrets: [customSecret],
      })
      const failingStore = createMemoryStore({
        failMarkHandledWith: new StateStoreError(
          `disk full token=${token} secret=${customSecret}`,
          '/tmp/state.json',
        ),
      })
      const watcher2 = track(
        createWatcher({
          source: {
            name: 'github',
            poll: vi.fn(async () => ({ events: [makeIssueLabelledEvent()] })),
          },
          store: failingStore,
          runner: createMockRunner(),
          repos: ['acme/app'],
          pollIntervalMs: 5_000,
          logger: storeLogger,
          secrets: [customSecret],
        }),
      )

      watcher2.start()
      await vi.advanceTimersByTimeAsync(0)

      expect(watcher2.getStatus().state).toBe('backing-off')
      expect(watcher2.getStatus().consecutiveErrors).toBe(1)
      expect(watcher2.getStatus().lastError).toContain(REDACTED)
      expect(watcher2.getStatus().lastError).not.toContain(token)
      expect(watcher2.getStatus().lastError).not.toContain(customSecret)
      expect(storeErrorLogs[0]).not.toContain(token)
      expect(storeErrorLogs[0]).not.toContain(customSecret)
    })
  })

  describe('notifications and runNowForIssue', () => {
    it('forwards pollResult.notifications to onNotification listeners with unsubscribe and error isolation', async () => {
      const customSecret = 'poll-notification-secret'
      const sourceNotifications: SourceNotification[] = [
        {
          kind: 'plan-ready',
          repo: 'acme/app',
          issue: 42,
          commentId: '9005',
          summary: `Plan posted with secret=${customSecret}`,
          timestamp: '2026-01-01T00:01:00.000Z',
        },
        {
          kind: 'run-blocked',
          repo: 'acme/app',
          issue: 43,
          commentId: null,
          summary: 'Issue is marked blocked.',
          timestamp: '2026-01-01T00:02:00.000Z',
        },
      ]

      let pollCount = 0
      const poll = vi.fn(async (): Promise<PollResult> => {
        pollCount += 1
        return {
          events: [],
          notifications: pollCount === 1 ? sourceNotifications : [sourceNotifications[0]!],
        }
      })

      const watcher = track(
        createWatcher({
          source: { name: 'github', poll },
          store: createMemoryStore(),
          runner: createMockRunner(),
          repos: ['acme/app'],
          pollIntervalMs: 5_000,
          webBaseUrl: 'https://github.enterprise.example',
          secrets: [customSecret],
        }),
      )

      const received: FactoryNotification[] = []
      const secondListenerReceived: FactoryNotification[] = []

      watcher.onNotification(() => {
        throw new Error('notification listener boom')
      })
      const unsubscribe = watcher.onNotification((notification) => {
        received.push(notification)
        // Mutating snapshot must not leak to other listeners
        notification.body = 'MUTATED'
      })
      watcher.onNotification((notification) => {
        secondListenerReceived.push(notification)
      })

      watcher.start()
      await vi.advanceTimersByTimeAsync(0)

      expect(received).toHaveLength(2)
      expect(secondListenerReceived).toHaveLength(2)
      expect(secondListenerReceived[0]).toEqual({
        kind: 'plan-ready',
        repo: 'acme/app',
        issue: 42,
        url: 'https://github.enterprise.example/acme/app/issues/42',
        title: 'Plan ready: acme/app#42',
        body: `Plan posted with secret=${REDACTED}`,
        dedupeKey: 'source:plan-ready:acme/app#42:9005',
        timestamp: '2026-01-01T00:01:00.000Z',
      })
      expect(secondListenerReceived[1]).toEqual({
        kind: 'run-blocked',
        repo: 'acme/app',
        issue: 43,
        url: 'https://github.enterprise.example/acme/app/issues/43',
        title: 'Run blocked: acme/app#43',
        body: 'Issue is marked blocked.',
        dedupeKey: 'source:run-blocked:acme/app#43:2026-01-01T00:02:00.000Z',
        timestamp: '2026-01-01T00:02:00.000Z',
      })

      unsubscribe()
      unsubscribe() // idempotent

      await vi.advanceTimersByTimeAsync(5_000)
      expect(received).toHaveLength(2)
      expect(secondListenerReceived).toHaveLength(3)
    })

    it('emits notifications on FactoryRunner completion for all 4 outcomes via readLogTail and on !ok / rejection / sync throw', async () => {
      const customSecret = 'run-error-secret'
      const logContents: Record<string, string> = {
        '/logs/1.log': 'Posted plan <!-- dark-factory:plan -->',
        '/logs/2.log': 'Issue labelled needs-answer awaiting reply',
        '/logs/3.log': 'status: blocked due to claim held',
        '/logs/4.log': 'All checks passed cleanly',
      }

      const events = [
        makeIssueLabelledEvent({ issue: 1 }),
        makeIssueLabelledEvent({ issue: 2 }),
        makeIssueLabelledEvent({ issue: 3 }),
        makeIssueLabelledEvent({ issue: 4 }),
        makeIssueLabelledEvent({ issue: 5 }),
        makeIssueLabelledEvent({ issue: 6 }),
        makeIssueLabelledEvent({ issue: 7 }),
      ]

      let polled = false
      const poll = vi.fn(async (): Promise<PollResult> => {
        if (polled) {
          return { events: [] }
        }
        polled = true
        return { events }
      })

      const runner: FactoryRunner = {
        isRunning: () => false,
        run(request: FactoryRunRequest): Promise<FactoryRunResult> {
          if (request.issue === 6) {
            return Promise.reject(new Error(`async failure secret=${customSecret}`))
          }
          if (request.issue === 7) {
            throw new Error(`sync failure secret=${customSecret}`)
          }
          if (request.issue === 5) {
            return Promise.resolve({
              status: 'completed',
              ok: false,
              exitCode: 2,
              signal: null,
              logPath: '/logs/5.log',
              durationMs: 10,
              repo: request.repo,
              issue: request.issue,
              mode: request.mode,
            })
          }
          return Promise.resolve({
            status: 'completed',
            ok: true,
            exitCode: 0,
            signal: null,
            logPath: `/logs/${request.issue}.log`,
            durationMs: 10,
            repo: request.repo,
            issue: request.issue,
            mode: request.mode,
          })
        },
      }

      const readLogTail = vi.fn((logPath: string) => logContents[logPath])
      const watcher = track(
        createWatcher({
          source: { name: 'github', poll },
          store: createMemoryStore(),
          runner,
          repos: ['acme/app'],
          pollIntervalMs: 5_000,
          readLogTail,
          secrets: [customSecret],
        }),
      )

      const notifications: FactoryNotification[] = []
      watcher.onNotification((n) => notifications.push(n))

      watcher.start()
      await vi.advanceTimersByTimeAsync(0)

      expect(readLogTail).toHaveBeenCalledTimes(4)
      expect(readLogTail).not.toHaveBeenCalledWith('/logs/5.log')

      const byIssue = new Map(notifications.map((n) => [n.issue, n]))
      expect(byIssue.get(1)).toMatchObject({
        kind: 'plan-ready',
        dedupeKey: 'run:plan-ready:acme/app#1:/logs/1.log',
      })
      expect(byIssue.get(2)).toMatchObject({
        kind: 'question',
        dedupeKey: 'run:question:acme/app#2:/logs/2.log',
      })
      expect(byIssue.get(3)).toMatchObject({
        kind: 'run-blocked',
        dedupeKey: 'run:run-blocked:acme/app#3:/logs/3.log',
      })
      expect(byIssue.get(4)).toMatchObject({
        kind: 'done',
        dedupeKey: 'run:done:acme/app#4:/logs/4.log',
      })
      expect(byIssue.get(5)).toMatchObject({
        kind: 'run-blocked',
        dedupeKey: 'run:run-blocked:acme/app#5:/logs/5.log',
      })
      expect(byIssue.get(6)).toMatchObject({
        kind: 'run-blocked',
        body: `async failure secret=${REDACTED}`,
      })
      expect(byIssue.get(6)?.dedupeKey).toMatch(/^run-error:acme\/app#6:/)
      expect(byIssue.get(7)).toMatchObject({
        kind: 'run-blocked',
        body: `sync failure secret=${REDACTED}`,
      })
      expect(byIssue.get(7)?.dedupeKey).toMatch(/^run-error:acme\/app#7:/)
    })

    it('runNowForIssue dispatches start (default) and resume runs, returns FactoryRunResult including busy, updates activeRuns, and emits notifications', async () => {
      const startDeferred = createDeferred<FactoryRunResult>()
      const runner = createMockRunner((request) => {
        if (request.issue === 10) {
          return startDeferred.promise
        }
        if (request.issue === 11) {
          return Promise.resolve({
            status: 'completed',
            ok: true,
            exitCode: 0,
            signal: null,
            logPath: '/logs/11.log',
            durationMs: 12,
            repo: request.repo,
            issue: request.issue,
            mode: request.mode,
          })
        }
        return Promise.resolve({
          status: 'busy',
          repo: request.repo,
          issue: request.issue,
          mode: request.mode,
          activeRunStartedAt: '2026-01-01T00:00:00.000Z',
        })
      })

      const watcher = track(
        createWatcher({
          source: { name: 'github', poll: vi.fn(async () => ({ events: [] })) },
          store: createMemoryStore(),
          runner,
          repos: ['acme/app'],
          pollIntervalMs: 5_000,
          readLogTail: () => 'All done',
        }),
      )

      const notifications: FactoryNotification[] = []
      watcher.onNotification((n) => notifications.push(n))

      // 1. Default mode = 'start'
      const startPromise = watcher.runNowForIssue({ repo: 'acme/app', issue: 10 })
      expect(watcher.getStatus().activeRuns).toBe(1)
      expect(runner.requests[0]).toEqual({ repo: 'acme/app', issue: 10, mode: 'start' })

      // 2. Resume with replyBody
      const resumeResult = await watcher.runNowForIssue({
        repo: 'acme/app',
        issue: 11,
        mode: 'resume',
        replyBody: 'Approved!',
      })
      expect(runner.requests[1]).toEqual({
        repo: 'acme/app',
        issue: 11,
        mode: 'resume',
        replyBody: 'Approved!',
      })
      expect(resumeResult).toMatchObject({
        status: 'completed',
        ok: true,
        issue: 11,
        mode: 'resume',
      })

      // 3. Busy result -> returned directly, no notification emitted
      const busyResult = await watcher.runNowForIssue({ repo: 'acme/app', issue: 12 })
      expect(busyResult).toEqual({
        status: 'busy',
        repo: 'acme/app',
        issue: 12,
        mode: 'start',
        activeRunStartedAt: '2026-01-01T00:00:00.000Z',
      })

      // Complete the in-flight start run
      startDeferred.resolve({
        status: 'completed',
        ok: true,
        exitCode: 0,
        signal: null,
        logPath: '/logs/10.log',
        durationMs: 50,
        repo: 'acme/app',
        issue: 10,
        mode: 'start',
      })
      const startResult = await startPromise
      expect(startResult).toMatchObject({ status: 'completed', ok: true, issue: 10, mode: 'start' })
      expect(watcher.getStatus().activeRuns).toBe(0)

      // Notifications emitted for completed runs #11 and #10, not for busy #12
      expect(notifications.map((n) => `${n.kind}:${n.issue}`)).toEqual(['done:11', 'done:10'])
    })
  })
})
