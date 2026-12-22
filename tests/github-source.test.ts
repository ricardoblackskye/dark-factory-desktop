import { describe, expect, it } from 'vitest'
import {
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
    expect(extractIssueNumberFromUrl('https://api.github.com/repos/octocat/hello/issues/0')).toBe(
      null,
    )
    expect(extractIssueNumberFromUrl('https://api.github.com/repos/octocat/hello/pulls/12')).toBe(
      null,
    )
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
