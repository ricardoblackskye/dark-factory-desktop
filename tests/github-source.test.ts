import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  BLOCKED_LABELS,
  createGitHubSource,
  DEFAULT_RATE_LIMIT_BACKOFF_MS,
  EVE_COMMENT_PREFIX,
  extractIssueNumberFromUrl,
  GitHubSourceError,
  isBotAuthor,
  isFactoryBotComment,
  MIN_RATE_LIMIT_BACKOFF_MS,
  PARKED_LABEL,
  parseRateLimitBackoff,
  PLAN_MARKER,
  TRIGGER_LABEL,
} from '../src/github-source.js'
import { APP_VERSION } from '../src/index.js'
import type { IssueSource } from '../src/source.js'

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'github',
)

function loadFixtureRaw(filename: string): string {
  return readFileSync(path.join(FIXTURES_DIR, filename), 'utf8')
}

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  return new Response(payload, {
    status: init.status ?? 200,
    headers: {
      'content-type': 'application/json',
      ...init.headers,
    },
  })
}

describe('github-source constants and error', () => {
  it('exports the expected label, comment marker, and backoff constants', () => {
    expect(TRIGGER_LABEL).toBe('dark-factory')
    expect(PARKED_LABEL).toBe('needs-answer')
    expect(EVE_COMMENT_PREFIX).toBe('🤖 **Eve** (Dark Factory)')
    expect(PLAN_MARKER).toBe('<!-- dark-factory:plan -->')
    expect(MIN_RATE_LIMIT_BACKOFF_MS).toBe(1_000)
    expect(DEFAULT_RATE_LIMIT_BACKOFF_MS).toBe(60_000)
  })

  it('constructs GitHubSourceError with name, message, and optional status', () => {
    const withStatus = new GitHubSourceError('Request failed', 502)
    expect(withStatus).toBeInstanceOf(Error)
    expect(withStatus).toBeInstanceOf(GitHubSourceError)
    expect(withStatus.name).toBe('GitHubSourceError')
    expect(withStatus.message).toBe('Request failed')
    expect(withStatus.status).toBe(502)

    const withoutStatus = new GitHubSourceError('Network failure')
    expect(withoutStatus.name).toBe('GitHubSourceError')
    expect(withoutStatus.status).toBeUndefined()
  })
})

describe('isBotAuthor', () => {
  it('returns false for normal human users', () => {
    expect(isBotAuthor({ login: 'bob', type: 'User' })).toBe(false)
    expect(isBotAuthor({ login: 'alice' })).toBe(false)
  })

  it('returns true for logins ending with [bot] (case-insensitive)', () => {
    expect(isBotAuthor({ login: 'github-actions[bot]', type: 'User' })).toBe(true)
    expect(isBotAuthor({ login: 'dependabot[bot]' })).toBe(true)
    expect(isBotAuthor({ login: 'CustomApp[BOT] ' })).toBe(true)
  })

  it('returns true when user.type is Bot even without [bot] suffix', () => {
    expect(isBotAuthor({ login: 'eve-factory', type: 'Bot' })).toBe(true)
    expect(isBotAuthor({ login: 'eve-factory', type: ' bot ' })).toBe(true)
  })

  it('fails closed (returns true) for null, undefined, or missing/empty login', () => {
    expect(isBotAuthor(null)).toBe(true)
    expect(isBotAuthor(undefined)).toBe(true)
    expect(isBotAuthor({})).toBe(true)
    expect(isBotAuthor({ login: null, type: 'User' })).toBe(true)
    expect(isBotAuthor({ login: '', type: 'User' })).toBe(true)
    expect(isBotAuthor({ login: '   ', type: 'User' })).toBe(true)
  })
})

describe('isFactoryBotComment', () => {
  it('returns false for normal human comments', () => {
    expect(
      isFactoryBotComment({
        user: { login: 'bob', type: 'User' },
        body: 'Looks good to me, please proceed.',
      }),
    ).toBe(false)
    expect(
      isFactoryBotComment({
        user: { login: 'bob', type: 'User' },
        body: null,
      }),
    ).toBe(false)
  })

  it('returns true for comments authored by bots or missing users', () => {
    expect(
      isFactoryBotComment({
        user: { login: 'github-actions[bot]', type: 'Bot' },
        body: 'CI passed',
      }),
    ).toBe(true)
    expect(
      isFactoryBotComment({
        user: null,
        body: 'Ghost comment',
      }),
    ).toBe(true)
  })

  it('returns true when body starts with Eve comment prefix even from a human user', () => {
    expect(
      isFactoryBotComment({
        user: { login: 'alice', type: 'User' },
        body: `${EVE_COMMENT_PREFIX}\nHere is the status update.`,
      }),
    ).toBe(true)
    expect(
      isFactoryBotComment({
        user: { login: 'alice', type: 'User' },
        body: `  \n\t ${EVE_COMMENT_PREFIX} — starting work`,
      }),
    ).toBe(true)
  })

  it('returns true when body contains the plan marker anywhere even from a human user', () => {
    expect(
      isFactoryBotComment({
        user: { login: 'alice', type: 'User' },
        body: `Proposed implementation plan:\n\n${PLAN_MARKER}\n- Step 1`,
      }),
    ).toBe(true)
  })
})

describe('parseRateLimitBackoff', () => {
  const fixedNow = new Date('2026-06-01T12:00:00.000Z')

  it.each([200, 201, 404, 500])('returns not rate-limited for status %d', (status) => {
    const headers = new Headers({
      'retry-after': '120',
      'x-ratelimit-remaining': '0',
    })
    expect(parseRateLimitBackoff(status, headers, fixedNow)).toEqual({ rateLimited: false })
  })

  it('handles 429 with numeric Retry-After seconds', () => {
    const headers = new Headers({ 'retry-after': '45' })
    expect(parseRateLimitBackoff(429, headers, fixedNow)).toEqual({
      rateLimited: true,
      retryAfterMs: 45_000,
    })
  })

  it('handles 429 with HTTP-date Retry-After header', () => {
    const futureDate = new Date(fixedNow.getTime() + 90_000).toUTCString()
    const headers = new Headers({ 'retry-after': futureDate })
    expect(parseRateLimitBackoff(429, headers, fixedNow)).toEqual({
      rateLimited: true,
      retryAfterMs: 90_000,
    })
  })

  it('handles 429 with X-RateLimit-Reset epoch seconds', () => {
    const resetEpochSeconds = Math.floor(fixedNow.getTime() / 1_000) + 120
    const headers = new Headers({ 'x-ratelimit-reset': String(resetEpochSeconds) })
    expect(parseRateLimitBackoff(429, headers, fixedNow)).toEqual({
      rateLimited: true,
      retryAfterMs: 120_000,
    })
  })

  it('clamps past X-RateLimit-Reset and zero Retry-After to MIN_RATE_LIMIT_BACKOFF_MS', () => {
    const pastEpochSeconds = Math.floor(fixedNow.getTime() / 1_000) - 30
    expect(
      parseRateLimitBackoff(
        429,
        new Headers({ 'x-ratelimit-reset': String(pastEpochSeconds) }),
        fixedNow,
      ),
    ).toEqual({
      rateLimited: true,
      retryAfterMs: MIN_RATE_LIMIT_BACKOFF_MS,
    })

    expect(parseRateLimitBackoff(429, new Headers({ 'retry-after': '0' }), fixedNow)).toEqual({
      rateLimited: true,
      retryAfterMs: MIN_RATE_LIMIT_BACKOFF_MS,
    })
  })

  it('falls back to DEFAULT_RATE_LIMIT_BACKOFF_MS on 429 with no or invalid headers', () => {
    expect(parseRateLimitBackoff(429, new Headers(), fixedNow)).toEqual({
      rateLimited: true,
      retryAfterMs: DEFAULT_RATE_LIMIT_BACKOFF_MS,
    })
    expect(
      parseRateLimitBackoff(429, new Headers({ 'retry-after': 'not-a-date' }), fixedNow),
    ).toEqual({
      rateLimited: true,
      retryAfterMs: DEFAULT_RATE_LIMIT_BACKOFF_MS,
    })
    expect(parseRateLimitBackoff(429, new Headers({ 'retry-after': '   ' }), fixedNow)).toEqual({
      rateLimited: true,
      retryAfterMs: DEFAULT_RATE_LIMIT_BACKOFF_MS,
    })
    expect(
      parseRateLimitBackoff(429, new Headers({ 'x-ratelimit-reset': 'invalid' }), fixedNow),
    ).toEqual({
      rateLimited: true,
      retryAfterMs: DEFAULT_RATE_LIMIT_BACKOFF_MS,
    })
  })

  it('handles 403 with X-RateLimit-Remaining: 0 and X-RateLimit-Reset', () => {
    const resetEpochSeconds = Math.floor(fixedNow.getTime() / 1_000) + 300
    const headers = new Headers({
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(resetEpochSeconds),
    })
    expect(parseRateLimitBackoff(403, headers, fixedNow)).toEqual({
      rateLimited: true,
      retryAfterMs: 300_000,
    })
  })

  it('handles minimal 403 fixture with X-RateLimit-Reset only (no X-RateLimit-Remaining)', () => {
    const resetEpochSeconds = Math.floor(fixedNow.getTime() / 1_000) + 75
    const headers = new Headers({
      'x-ratelimit-reset': String(resetEpochSeconds),
    })
    expect(parseRateLimitBackoff(403, headers, fixedNow)).toEqual({
      rateLimited: true,
      retryAfterMs: 75_000,
    })
  })

  it('handles 403 with Retry-After header', () => {
    const headers = new Headers({ 'retry-after': '30' })
    expect(parseRateLimitBackoff(403, headers, fixedNow)).toEqual({
      rateLimited: true,
      retryAfterMs: 30_000,
    })
  })

  it('handles 403 secondary rate-limit response body text', () => {
    const headers = new Headers({ 'x-ratelimit-remaining': '4999' })
    expect(
      parseRateLimitBackoff(
        403,
        headers,
        fixedNow,
        '{"message":"You have exceeded a secondary rate limit. Please wait a few minutes."}',
      ),
    ).toEqual({
      rateLimited: true,
      retryAfterMs: DEFAULT_RATE_LIMIT_BACKOFF_MS,
    })
  })

  it('does NOT treat a 403 permission error as rate-limited', () => {
    const headers = new Headers({
      'x-ratelimit-remaining': '4999',
      'x-ratelimit-reset': String(Math.floor(fixedNow.getTime() / 1_000) + 3600),
    })
    expect(
      parseRateLimitBackoff(
        403,
        headers,
        fixedNow,
        '{"message":"Resource not accessible by integration"}',
      ),
    ).toEqual({ rateLimited: false })
  })

  it('prefers Retry-After over X-RateLimit-Reset when both headers are present', () => {
    const resetEpochSeconds = Math.floor(fixedNow.getTime() / 1_000) + 300
    const headers = new Headers({
      'retry-after': '12',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(resetEpochSeconds),
    })
    expect(parseRateLimitBackoff(429, headers, fixedNow)).toEqual({
      rateLimited: true,
      retryAfterMs: 12_000,
    })
    expect(parseRateLimitBackoff(403, headers, fixedNow)).toEqual({
      rateLimited: true,
      retryAfterMs: 12_000,
    })
  })

  it('uses current time when now parameter is omitted', () => {
    const result = parseRateLimitBackoff(429, new Headers({ 'retry-after': '15' }))
    expect(result).toEqual({ rateLimited: true, retryAfterMs: 15_000 })
  })
})

describe('extractIssueNumberFromUrl', () => {
  it('extracts positive issue numbers from valid GitHub issue URLs', () => {
    expect(extractIssueNumberFromUrl('https://api.github.com/repos/octocat/hello/issues/42')).toBe(
      42,
    )
    expect(extractIssueNumberFromUrl('  https://github.com/octocat/hello/issues/7  ')).toBe(7)
  })

  it('returns null for invalid URLs, zero, PR URLs, or unsafe integers', () => {
    expect(
      extractIssueNumberFromUrl('https://api.github.com/repos/octocat/hello/issues/0'),
    ).toBeNull()
    expect(
      extractIssueNumberFromUrl('https://api.github.com/repos/octocat/hello/pulls/12'),
    ).toBeNull()
    expect(
      extractIssueNumberFromUrl('https://api.github.com/repos/octocat/hello/issues/abc'),
    ).toBeNull()
    expect(
      extractIssueNumberFromUrl(
        'https://api.github.com/repos/octocat/hello/issues/99999999999999999999999',
      ),
    ).toBeNull()
    expect(extractIssueNumberFromUrl('')).toBeNull()
  })
})

describe('createGitHubSource', () => {
  it('exposes name "github" and emits only human non-parked issue-labelled events from issues-labelled.json', async () => {
    const issuesFixture = loadFixtureRaw('issues-labelled.json')
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.includes('/issues/comments')) {
        return jsonResponse([])
      }
      if (url.includes('/issues?')) {
        return jsonResponse(issuesFixture, { headers: { etag: '"issues-etag-1"' } })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const source = createGitHubSource({ fetchImpl: fetchMock })
    expect(source.name).toBe('github')

    const result = await source.poll('acme/widget')
    expect(result.rateLimited).toBeUndefined()
    expect(result.events).toEqual([
      {
        type: 'issue-labelled',
        label: 'dark-factory',
        repo: 'acme/widget',
        issue: 42,
        commentId: null,
        author: 'alice',
        body: 'Please add a command to export widget settings as JSON.',
        timestamp: '2026-12-22T10:00:00Z',
      },
    ])
  })

  it('emits only human comment-created events on parked issues from issues-parked.json + comments-human-and-bot.json', async () => {
    const parkedFixture = loadFixtureRaw('issues-parked.json')
    const commentsFixture = loadFixtureRaw('comments-human-and-bot.json')
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.includes('/issues/comments')) {
        return jsonResponse(commentsFixture, { headers: { etag: '"comments-etag-1"' } })
      }
      if (url.includes('/issues?')) {
        return jsonResponse(parkedFixture, { headers: { etag: '"parked-etag-1"' } })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const source = createGitHubSource({ fetchImpl: fetchMock })
    const result = await source.poll('acme/widget')

    expect(result.events).toEqual([
      {
        type: 'comment-created',
        repo: 'acme/widget',
        issue: 44,
        commentId: '9001',
        author: 'alice',
        body: 'Approved — please proceed with the plan.',
        timestamp: '2026-12-22T10:10:00Z',
      },
    ])
  })

  it('skips /issues/comments when no parked issues exist, sends required headers, advances since, caches etag, and handles 304', async () => {
    const token = ['ghp', 'SyntheticHeaderToken0001'].join('_')
    const singleIssue = [
      {
        id: 10042,
        number: 42,
        state: 'open',
        title: 'Export widget',
        body: null,
        user: { login: 'alice', type: 'User' },
        labels: [' DARK-FACTORY '],
        created_at: '2026-12-22T09:55:00Z',
        updated_at: '2026-12-22T10:00:00Z',
      },
    ]

    const calls: Array<{ url: string; headers: Headers }> = []
    let callIndex = 0
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      calls.push({ url, headers })
      callIndex += 1

      if (callIndex === 1) {
        return jsonResponse(singleIssue, { headers: { etag: '"etag-poll-1"' } })
      }
      if (callIndex === 2) {
        return jsonResponse([], { headers: { etag: '"etag-poll-2"' } })
      }
      if (callIndex === 3) {
        return new Response(null, { status: 304 })
      }
      throw new Error(`Unexpected call #${callIndex}: ${url}`)
    })

    const source = createGitHubSource({
      token,
      fetchImpl: fetchMock,
      apiBaseUrl: 'https://github.example.test/api/v3/',
      initialSince: '2026-12-22T09:00:00Z',
    })

    // Poll 1: receives issue #42 (not parked) -> skips /issues/comments, advances since, clears etag
    const poll1 = await source.poll('acme/widget')
    expect(poll1.events).toHaveLength(1)
    expect(poll1.events[0]?.body).toBe('')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe(
      'https://github.example.test/api/v3/repos/acme/widget/issues?state=open&sort=updated&direction=asc&per_page=100&since=2026-12-22T09%3A00%3A00Z',
    )
    expect(calls[0]?.headers.get('accept')).toBe('application/vnd.github+json')
    expect(calls[0]?.headers.get('user-agent')).toBe(`dark-factory-desktop/${APP_VERSION}`)
    expect(calls[0]?.headers.get('x-github-api-version')).toBe('2022-11-28')
    expect(calls[0]?.headers.get('authorization')).toBe(`Bearer ${token}`)
    expect(calls[0]?.headers.get('if-none-match')).toBeNull()

    // Poll 2: since advanced to 2026-12-22T10:00:00Z, no If-None-Match (cleared when since changed);
    // returns [] -> since unchanged -> caches etag-poll-2
    const poll2 = await source.poll('acme/widget')
    expect(poll2.events).toEqual([])
    expect(calls).toHaveLength(2)
    expect(calls[1]?.url).toContain('since=2026-12-22T10%3A00%3A00Z')
    expect(calls[1]?.headers.get('if-none-match')).toBeNull()

    // Poll 3: sends If-None-Match: "etag-poll-2" and receives 304 Not Modified
    const poll3 = await source.poll('acme/widget')
    expect(poll3).toEqual({ events: [] })
    expect(calls).toHaveLength(3)
    expect(calls[2]?.headers.get('if-none-match')).toBe('"etag-poll-2"')
  })

  it('continues polling /issues/comments when /issues returns 304 if parked issues are known, and stops when no longer parked', async () => {
    const parkedFixture = loadFixtureRaw('issues-parked.json')
    const commentsFixture = loadFixtureRaw('comments-human-and-bot.json')
    const resumedIssue = [
      {
        id: 10044,
        number: 44,
        state: 'open',
        title: 'Clarify export schema',
        body: 'Resumed after answer.',
        user: { login: 'alice', type: 'User' },
        labels: [{ name: 'dark-factory' }],
        created_at: '2026-12-22T09:57:00Z',
        updated_at: '2026-12-22T10:20:00Z',
      },
    ]

    let pollStep = 0
    const urls: string[] = []
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      urls.push(url)

      if (url.includes('/issues/comments')) {
        if (pollStep === 1) {
          return jsonResponse([], { headers: { etag: '"c-etag-1"' } })
        }
        if (pollStep === 2) {
          return jsonResponse(commentsFixture, { headers: { etag: '"c-etag-2"' } })
        }
        throw new Error(`Unexpected comments call at step ${pollStep}`)
      }

      if (pollStep === 1) {
        return jsonResponse(parkedFixture, { headers: { etag: '"i-etag-1"' } })
      }
      if (pollStep === 2) {
        return new Response(null, { status: 304 })
      }
      if (pollStep === 3) {
        return jsonResponse(resumedIssue, { headers: { etag: '"i-etag-3"' } })
      }
      throw new Error(`Unexpected issues call at step ${pollStep}`)
    })

    const source = createGitHubSource({ fetchImpl: fetchMock })

    // Step 1: discovers parked #44; comments returns []
    pollStep = 1
    const r1 = await source.poll('acme/widget')
    expect(r1.events).toEqual([])
    expect(urls).toHaveLength(2)

    // Step 2: /issues returns 304, but #44 is still known parked so /issues/comments IS polled
    pollStep = 2
    const r2 = await source.poll('acme/widget')
    expect(r2.events).toHaveLength(1)
    expect(r2.events[0]?.type).toBe('comment-created')
    expect(r2.events[0]?.commentId).toBe('9001')
    expect(urls).toHaveLength(4)

    // Step 3: #44 loses needs-answer label -> /issues/comments is NOT polled
    pollStep = 3
    const r3 = await source.poll('acme/widget')
    expect(r3.events).toHaveLength(1)
    expect(r3.events[0]?.type).toBe('issue-labelled')
    expect(r3.events[0]?.issue).toBe(44)
    expect(urls).toHaveLength(5)
  })

  it('handles 403 rate limit (rate-limit-403.json) without advancing cursor so subsequent retry emits the event', async () => {
    const rateLimitFixture = loadFixtureRaw('rate-limit-403.json')
    const issuesFixture = loadFixtureRaw('issues-labelled.json')
    const fixedNow = new Date('2026-12-22T10:00:00.000Z')
    const resetEpoch = Math.floor(fixedNow.getTime() / 1_000) + 120

    let attempt = 0
    const issueUrls: string[] = []
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.includes('/issues/comments')) {
        return jsonResponse([])
      }
      issueUrls.push(url)
      attempt += 1
      if (attempt === 1) {
        return jsonResponse(rateLimitFixture, {
          status: 403,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(resetEpoch),
          },
        })
      }
      return jsonResponse(issuesFixture)
    })

    const source = createGitHubSource({
      fetchImpl: fetchMock,
      now: () => fixedNow,
    })

    const limited = await source.poll('acme/widget')
    expect(limited).toEqual({
      events: [],
      rateLimited: true,
      retryAfterMs: 120_000,
    })

    const retried = await source.poll('acme/widget')
    expect(retried.rateLimited).toBeUndefined()
    expect(retried.events).toHaveLength(1)
    expect(retried.events[0]?.issue).toBe(42)
    expect(issueUrls[0]).toBe(issueUrls[1])
    expect(issueUrls[1]).not.toContain('since=')
  })

  it('preserves both cursors atomically when /issues returns 200 and /issues/comments returns 429', async () => {
    const parkedFixture = loadFixtureRaw('issues-parked.json')
    const commentsFixture = loadFixtureRaw('comments-human-and-bot.json')
    const fixedNow = new Date('2026-12-22T10:00:00.000Z')

    let commentsAttempt = 0
    const issueUrls: string[] = []
    const commentUrls: string[] = []
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.includes('/issues/comments')) {
        commentUrls.push(url)
        commentsAttempt += 1
        if (commentsAttempt === 1) {
          return jsonResponse(
            { message: 'Too many requests' },
            { status: 429, headers: { 'retry-after': '45' } },
          )
        }
        return jsonResponse(commentsFixture)
      }
      issueUrls.push(url)
      return jsonResponse(parkedFixture, { headers: { etag: '"parked-etag"' } })
    })

    const source = createGitHubSource({
      fetchImpl: fetchMock,
      now: () => fixedNow,
    })

    // First poll: /issues succeeds (200), /issues/comments rate-limits (429)
    const first = await source.poll('acme/widget')
    expect(first).toEqual({
      events: [],
      rateLimited: true,
      retryAfterMs: 45_000,
    })

    // Retry poll: neither issues nor comments cursor was mutated, so the comment event is not lost
    const retry = await source.poll('acme/widget')
    expect(retry.rateLimited).toBeUndefined()
    expect(retry.events).toHaveLength(1)
    expect(retry.events[0]?.type).toBe('comment-created')
    expect(retry.events[0]?.commentId).toBe('9001')
    expect(issueUrls[0]).toBe(issueUrls[1])
    expect(commentUrls[0]).toBe(commentUrls[1])
  })

  it('throws redacted GitHubSourceError on permission 403, 500, invalid JSON, non-array JSON, and network errors', async () => {
    const secretToken = ['ghp', 'SyntheticLeakCanary9999'].join('_')

    // 1. Permission 403 (positive X-RateLimit-Remaining, no rate-limit text)
    const perm403Source = createGitHubSource({
      token: secretToken,
      fetchImpl: vi.fn<typeof fetch>(async () =>
        jsonResponse(
          { message: `Forbidden for token ${secretToken}` },
          {
            status: 403,
            headers: { 'x-ratelimit-remaining': '4999' },
          },
        ),
      ),
    })
    await expect(perm403Source.poll('acme/widget')).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(GitHubSourceError)
      const gErr = err as GitHubSourceError
      expect(gErr.status).toBe(403)
      expect(gErr.message).not.toContain(secretToken)
      expect(gErr.message).toContain('[REDACTED]')
      return true
    })

    // 2. HTTP 500
    const server500Source = createGitHubSource({
      token: secretToken,
      fetchImpl: vi.fn<typeof fetch>(
        async () => new Response(`Internal error with ${secretToken}`, { status: 500 }),
      ),
    })
    await expect(server500Source.poll('acme/widget')).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(GitHubSourceError)
      const gErr = err as GitHubSourceError
      expect(gErr.status).toBe(500)
      expect(gErr.message).not.toContain(secretToken)
      expect(gErr.message).toContain('[REDACTED]')
      return true
    })

    // 3. Invalid JSON
    const invalidJsonSource = createGitHubSource({
      token: secretToken,
      fetchImpl: vi.fn<typeof fetch>(
        async () => new Response(`not-json-${secretToken}`, { status: 200 }),
      ),
    })
    await expect(invalidJsonSource.poll('acme/widget')).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(GitHubSourceError)
      const gErr = err as GitHubSourceError
      expect(gErr.status).toBe(200)
      expect(gErr.message).not.toContain(secretToken)
      return true
    })

    // 4. Non-array JSON
    const nonArraySource = createGitHubSource({
      token: secretToken,
      fetchImpl: vi.fn<typeof fetch>(async () => jsonResponse({ notAnArray: true })),
    })
    await expect(nonArraySource.poll('acme/widget')).rejects.toBeInstanceOf(GitHubSourceError)

    // 5. Network error
    const networkSource = createGitHubSource({
      token: secretToken,
      fetchImpl: vi.fn<typeof fetch>(async () => {
        throw new Error(`ECONNREFUSED using ${secretToken}`)
      }),
    })
    await expect(networkSource.poll('acme/widget')).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(GitHubSourceError)
      const gErr = err as GitHubSourceError
      expect(gErr.status).toBeUndefined()
      expect(gErr.message).not.toContain(secretToken)
      expect(gErr.message).toContain('[REDACTED]')
      return true
    })
  })

  it('rejects invalid repo strings with GitHubSourceError without calling fetch', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const source = createGitHubSource({ fetchImpl: fetchMock })

    for (const badRepo of ['', 'no-slash', '../evil', 'acme/..', 'acme/.', 'a/b/c', '/widget']) {
      await expect(source.poll(badRepo)).rejects.toBeInstanceOf(GitHubSourceError)
    }

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('deduplicates inclusive since boundary issues and comments while emitting distinct items at the same timestamp', async () => {
    const T1 = '2026-12-22T10:00:00Z'
    const issue42 = {
      id: 10042,
      number: 42,
      state: 'open',
      body: 'Issue 42 at T1',
      user: { login: 'alice', type: 'User' },
      labels: [{ name: 'dark-factory' }],
      created_at: '2026-12-22T09:50:00Z',
      updated_at: T1,
    }
    const parked44 = {
      id: 10044,
      number: 44,
      state: 'open',
      body: 'Parked issue 44 at T1',
      user: { login: 'alice', type: 'User' },
      labels: [{ name: 'dark-factory' }, { name: 'needs-answer' }],
      created_at: '2026-12-22T09:51:00Z',
      updated_at: T1,
    }
    const issue45SameSecond = {
      id: 10045,
      number: 45,
      state: 'open',
      body: 'New issue 45 at T1',
      user: { login: 'bob', type: 'User' },
      labels: [{ name: 'dark-factory' }],
      created_at: T1,
      updated_at: T1,
    }
    const comment9001 = {
      id: 9001,
      issue_url: 'https://api.github.com/repos/acme/widget/issues/44',
      body: 'First answer at T1',
      user: { login: 'alice', type: 'User' },
      created_at: T1,
      updated_at: T1,
    }
    const comment9002SameSecond = {
      id: 9002,
      issue_url: 'https://api.github.com/repos/acme/widget/issues/44',
      body: 'Second answer at T1',
      user: { login: 'bob', type: 'User' },
      created_at: T1,
      updated_at: T1,
    }

    let step = 0
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.includes('/issues/comments')) {
        if (step === 1) {
          return jsonResponse([comment9001])
        }
        if (step === 2) {
          return jsonResponse([comment9001])
        }
        if (step === 3) {
          return jsonResponse([comment9001, comment9002SameSecond])
        }
        return jsonResponse([comment9001, comment9002SameSecond])
      }
      if (step === 1) {
        return jsonResponse([issue42, parked44])
      }
      if (step === 2) {
        return jsonResponse([issue42, parked44])
      }
      if (step === 3) {
        return jsonResponse([issue42, parked44, issue45SameSecond])
      }
      return jsonResponse([issue42, parked44, issue45SameSecond])
    })

    const source = createGitHubSource({ fetchImpl: fetchMock })

    // Poll 1: emits issue #42 and comment 9001, records both at T1 in seenAtSince
    step = 1
    const poll1 = await source.poll('acme/widget')
    expect(poll1.events.map((e) => `${e.type}:${e.issue}:${e.commentId ?? ''}`)).toEqual([
      'issue-labelled:42:',
      'comment-created:44:9001',
    ])

    // Poll 2 (since=T1): GitHub echoes boundary issue #42, parked #44, and boundary comment 9001 -> emits []
    step = 2
    const poll2 = await source.poll('acme/widget')
    expect(poll2.events).toEqual([])

    // Poll 3 (since=T1): echoes #42, #44, 9001 AND adds distinct issue #45 and comment 9002 at exact same T1
    step = 3
    const poll3 = await source.poll('acme/widget')
    expect(poll3.events.map((e) => `${e.type}:${e.issue}:${e.commentId ?? ''}`)).toEqual([
      'issue-labelled:45:',
      'comment-created:44:9002',
    ])

    // Poll 4 (since=T1): #45 and 9002 were merged into seenAtSince, so echoing everything emits []
    step = 4
    const poll4 = await source.poll('acme/widget')
    expect(poll4.events).toEqual([])
  })

  it('does not mutate seenAtSince on 403/429 rate limits so retries still emit new boundary items', async () => {
    const T1 = '2026-12-22T10:00:00Z'
    const fixedNow = new Date('2026-12-22T10:00:00.000Z')
    const issue42 = {
      id: 10042,
      number: 42,
      state: 'open',
      body: 'Issue 42',
      user: { login: 'alice', type: 'User' },
      labels: [{ name: 'dark-factory' }],
      created_at: T1,
      updated_at: T1,
    }
    const parked44 = {
      id: 10044,
      number: 44,
      state: 'open',
      body: 'Parked 44',
      user: { login: 'alice', type: 'User' },
      labels: [{ name: 'dark-factory' }, { name: 'needs-answer' }],
      created_at: T1,
      updated_at: T1,
    }
    const issue45SameSecond = {
      id: 10045,
      number: 45,
      state: 'open',
      body: 'Issue 45',
      user: { login: 'bob', type: 'User' },
      labels: [{ name: 'dark-factory' }],
      created_at: T1,
      updated_at: T1,
    }
    const comment9000 = {
      id: 9000,
      issue_url: 'https://api.github.com/repos/acme/widget/issues/44',
      body: 'Comment 9000',
      user: { login: 'alice', type: 'User' },
      created_at: T1,
      updated_at: T1,
    }
    const comment9001 = {
      id: 9001,
      issue_url: 'https://api.github.com/repos/acme/widget/issues/44',
      body: 'Comment 9001',
      user: { login: 'alice', type: 'User' },
      created_at: T1,
      updated_at: T1,
    }

    let step = 0
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.includes('/issues/comments')) {
        if (step === 1) {
          return jsonResponse([comment9000])
        }
        if (step === 2) {
          return jsonResponse(
            { message: 'Too many requests' },
            { status: 429, headers: { 'retry-after': '30' } },
          )
        }
        return jsonResponse([comment9000, comment9001])
      }

      if (step === 1) {
        return jsonResponse([issue42, parked44])
      }
      if (step === 2) {
        // /issues succeeds with new #45 at T1 before /issues/comments hits 429
        return jsonResponse([issue42, parked44, issue45SameSecond])
      }
      if (step === 3) {
        // 403 rate limit on /issues
        return jsonResponse(
          { message: 'API rate limit exceeded' },
          {
            status: 403,
            headers: {
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(Math.floor(fixedNow.getTime() / 1_000) + 60),
            },
          },
        )
      }
      return jsonResponse([issue42, parked44, issue45SameSecond])
    })

    const source = createGitHubSource({ fetchImpl: fetchMock, now: () => fixedNow })

    // Poll 1: commits issues.seenAtSince = {42:T1, 44:T1} and comments.seenAtSince = {9000}
    step = 1
    const poll1 = await source.poll('acme/widget')
    expect(poll1.events.map((e) => `${e.type}:${e.issue}:${e.commentId ?? ''}`)).toEqual([
      'issue-labelled:42:',
      'comment-created:44:9000',
    ])

    // Poll 2: /issues sees #45 at T1, then /issues/comments returns 429 -> must NOT commit #45 into seenAtSince
    step = 2
    const poll2 = await source.poll('acme/widget')
    expect(poll2).toEqual({ events: [], rateLimited: true, retryAfterMs: 30_000 })

    // Poll 3: /issues returns 403 rate limit -> must NOT mutate cursors
    step = 3
    const poll3 = await source.poll('acme/widget')
    expect(poll3).toEqual({ events: [], rateLimited: true, retryAfterMs: 60_000 })

    // Poll 4: retry succeeds -> #42 and 9000 stay deduplicated from Poll 1; #45 and 9001 ARE emitted
    step = 4
    const poll4 = await source.poll('acme/widget')
    expect(poll4.rateLimited).toBeUndefined()
    expect(poll4.events.map((e) => `${e.type}:${e.issue}:${e.commentId ?? ''}`)).toEqual([
      'issue-labelled:45:',
      'comment-created:44:9001',
    ])
  })

  it('satisfies the board-agnostic IssueSource seam identically to a stub Linear source', async () => {
    async function collectIssues(source: IssueSource, repo: string): Promise<number[]> {
      const result = await source.poll(repo)
      return result.events.map((event) => event.issue)
    }

    const issuesFixture = loadFixtureRaw('issues-labelled.json')
    const githubSource = createGitHubSource({
      fetchImpl: vi.fn<typeof fetch>(async (input) => {
        if (String(input).includes('/issues/comments')) {
          return jsonResponse([])
        }
        return jsonResponse(issuesFixture)
      }),
    })

    const linearStub: IssueSource = {
      name: 'linear',
      async poll(repo: string) {
        return {
          events: [
            {
              type: 'issue-labelled',
              label: TRIGGER_LABEL,
              repo,
              issue: 101,
              commentId: null,
              author: 'alice',
              body: 'Linear ticket body',
              timestamp: '2026-12-22T10:00:00Z',
            },
          ],
        }
      },
    }

    expect(await collectIssues(githubSource, 'acme/widget')).toEqual([42])
    expect(await collectIssues(linearStub, 'acme/widget')).toEqual([101])
  })

  describe('source notifications', () => {
    it('exports BLOCKED_LABELS containing blocked and dark-factory-blocked', () => {
      expect(BLOCKED_LABELS).toBeInstanceOf(Set)
      expect(BLOCKED_LABELS.has('blocked')).toBe(true)
      expect(BLOCKED_LABELS.has('dark-factory-blocked')).toBe(true)
    })

    it('emits plan-ready notification for Eve plan comment on parked issue without emitting a SourceEvent', async () => {
      const parkedIssues = [
        {
          id: 10044,
          number: 44,
          state: 'open',
          body: 'Clarify export schema',
          user: { login: 'alice', type: 'User' },
          labels: [{ name: 'dark-factory' }, { name: 'needs-answer' }],
          created_at: '2026-12-22T09:57:00Z',
          updated_at: '2026-12-22T10:00:00Z',
        },
      ]
      const comments = [
        {
          id: 9101,
          issue_url: 'https://api.github.com/repos/acme/widget/issues/44',
          user: { login: 'dark-factory-app[bot]', type: 'Bot' },
          body: `${EVE_COMMENT_PREFIX}\n\n${PLAN_MARKER}\n## Plan\n- Step 1`,
          created_at: '2026-12-22T10:14:00Z',
          updated_at: '2026-12-22T10:14:00Z',
        },
      ]

      const fetchMock = vi.fn<typeof fetch>(async (input) => {
        if (String(input).includes('/issues/comments')) {
          return jsonResponse(comments)
        }
        return jsonResponse(parkedIssues)
      })

      const source = createGitHubSource({ fetchImpl: fetchMock })
      const result = await source.poll('acme/widget')

      expect(result.events).toEqual([])
      expect(result.notifications).toEqual([
        {
          kind: 'plan-ready',
          repo: 'acme/widget',
          issue: 44,
          commentId: '9101',
          summary: 'Plan ready and awaiting approval.',
          timestamp: '2026-12-22T10:14:00Z',
        },
      ])

      // Boundary re-poll should not re-emit the same plan-ready notification
      const secondPoll = await source.poll('acme/widget')
      expect(secondPoll.events).toEqual([])
      expect(secondPoll.notifications).toBeUndefined()
    })

    it('emits question notification for Eve comment without plan marker (including [bot] author) without emitting a SourceEvent', async () => {
      const parkedIssues = [
        {
          id: 10044,
          number: 44,
          state: 'open',
          body: 'Clarify export schema',
          user: { login: 'alice', type: 'User' },
          labels: [{ name: 'dark-factory' }, { name: 'needs-answer' }],
          created_at: '2026-12-22T09:57:00Z',
          updated_at: '2026-12-22T10:00:00Z',
        },
      ]
      const comments = [
        {
          id: 9201,
          issue_url: 'https://api.github.com/repos/acme/widget/issues/44',
          user: { login: 'eve-factory[bot]', type: 'Bot' },
          body: `${EVE_COMMENT_PREFIX}\n\n### Clarifying question\nShould we support CSV export too?`,
          created_at: '2026-12-22T10:15:00Z',
          updated_at: '2026-12-22T10:15:00Z',
        },
        {
          id: 9202,
          issue_url: 'https://api.github.com/repos/acme/widget/issues/44',
          user: { login: 'alice', type: 'User' },
          body: `${EVE_COMMENT_PREFIX}\n   \n`,
          created_at: '2026-12-22T10:16:00Z',
          updated_at: '2026-12-22T10:16:00Z',
        },
      ]

      const fetchMock = vi.fn<typeof fetch>(async (input) => {
        if (String(input).includes('/issues/comments')) {
          return jsonResponse(comments)
        }
        return jsonResponse(parkedIssues)
      })

      const source = createGitHubSource({ fetchImpl: fetchMock })
      const result = await source.poll('acme/widget')

      expect(result.events).toEqual([])
      expect(result.notifications).toEqual([
        {
          kind: 'question',
          repo: 'acme/widget',
          issue: 44,
          commentId: '9201',
          summary: 'Clarifying question',
          timestamp: '2026-12-22T10:15:00Z',
        },
        {
          kind: 'question',
          repo: 'acme/widget',
          issue: 44,
          commentId: '9202',
          summary: 'Eve posted a question.',
          timestamp: '2026-12-22T10:16:00Z',
        },
      ])
    })

    it('emits run-blocked notification for open dark-factory issues with blocked or dark-factory-blocked labels and deduplicates on boundary re-poll', async () => {
      const T1 = '2026-12-22T10:30:00Z'
      const issues = [
        {
          id: 10050,
          number: 50,
          state: 'open',
          body: 'Waiting on dependency',
          user: { login: 'alice', type: 'User' },
          labels: [{ name: 'dark-factory' }, { name: 'blocked' }],
          created_at: '2026-12-22T10:00:00Z',
          updated_at: T1,
        },
        {
          id: 10051,
          number: 51,
          state: 'open',
          body: 'Blocked by factory',
          user: { login: 'bob', type: 'User' },
          labels: [{ name: 'dark-factory' }, { name: 'dark-factory-blocked' }],
          created_at: '2026-12-22T10:05:00Z',
          updated_at: T1,
        },
        {
          id: 10052,
          number: 52,
          state: 'open',
          body: 'Blocked without trigger label',
          user: { login: 'bob', type: 'User' },
          labels: [{ name: 'blocked' }],
          created_at: '2026-12-22T10:05:00Z',
          updated_at: T1,
        },
      ]

      const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(issues))
      const source = createGitHubSource({ fetchImpl: fetchMock })

      const poll1 = await source.poll('acme/widget')
      expect(poll1.notifications).toEqual([
        {
          kind: 'run-blocked',
          repo: 'acme/widget',
          issue: 50,
          commentId: null,
          summary: 'Issue is marked blocked.',
          timestamp: T1,
        },
        {
          kind: 'run-blocked',
          repo: 'acme/widget',
          issue: 51,
          commentId: null,
          summary: 'Issue is marked blocked.',
          timestamp: T1,
        },
      ])

      // Boundary re-poll echoes same issues at T1 -> deduplicated
      const poll2 = await source.poll('acme/widget')
      expect(poll2.notifications).toBeUndefined()
    })

    it('deduplicates run-blocked notifications by transition across updated_at changes and re-emits after unblock and re-block', async () => {
      const T1 = '2026-12-22T10:30:00Z'
      const T2 = '2026-12-22T10:35:00Z'
      const T3 = '2026-12-22T10:40:00Z'
      const T4 = '2026-12-22T10:45:00Z'

      let step = 0
      const fetchMock = vi.fn<typeof fetch>(async () => {
        if (step === 1) {
          return jsonResponse([
            {
              id: 10060,
              number: 60,
              state: 'open',
              body: 'Initially blocked',
              user: { login: 'alice', type: 'User' },
              labels: [{ name: 'dark-factory' }, { name: 'blocked' }],
              created_at: '2026-12-22T10:00:00Z',
              updated_at: T1,
            },
          ])
        }
        if (step === 2) {
          return jsonResponse([
            {
              id: 10060,
              number: 60,
              state: 'open',
              body: 'Still blocked after comment or edit',
              user: { login: 'alice', type: 'User' },
              labels: [{ name: 'dark-factory' }, { name: 'blocked' }],
              created_at: '2026-12-22T10:00:00Z',
              updated_at: T2,
            },
          ])
        }
        if (step === 3) {
          return jsonResponse([
            {
              id: 10060,
              number: 60,
              state: 'open',
              body: 'Unblocked',
              user: { login: 'alice', type: 'User' },
              labels: [{ name: 'dark-factory' }],
              created_at: '2026-12-22T10:00:00Z',
              updated_at: T3,
            },
          ])
        }
        return jsonResponse([
          {
            id: 10060,
            number: 60,
            state: 'open',
            body: 'Blocked again',
            user: { login: 'alice', type: 'User' },
            labels: [{ name: 'dark-factory' }, { name: 'blocked' }],
            created_at: '2026-12-22T10:00:00Z',
            updated_at: T4,
          },
        ])
      })

      const source = createGitHubSource({ fetchImpl: fetchMock })

      // Poll 1: dark-factory + blocked -> emits run-blocked
      step = 1
      const poll1 = await source.poll('acme/widget')
      expect(poll1.notifications).toEqual([
        {
          kind: 'run-blocked',
          repo: 'acme/widget',
          issue: 60,
          commentId: null,
          summary: 'Issue is marked blocked.',
          timestamp: T1,
        },
      ])

      // Poll 2: updated_at advances while still blocked -> does NOT re-emit run-blocked
      step = 2
      const poll2 = await source.poll('acme/widget')
      expect(poll2.notifications).toBeUndefined()

      // Poll 3: blocked label removed -> clears tracked state, no run-blocked notification
      step = 3
      const poll3 = await source.poll('acme/widget')
      expect(poll3.notifications).toBeUndefined()

      // Poll 4: blocked label re-added -> emits a fresh run-blocked notification
      step = 4
      const poll4 = await source.poll('acme/widget')
      expect(poll4.notifications).toEqual([
        {
          kind: 'run-blocked',
          repo: 'acme/widget',
          issue: 60,
          commentId: null,
          summary: 'Issue is marked blocked.',
          timestamp: T4,
        },
      ])
    })
  })
})
