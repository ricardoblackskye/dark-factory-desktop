export const TRIGGER_LABEL = 'dark-factory'
export const PARKED_LABEL = 'needs-answer'
export const EVE_COMMENT_PREFIX = '🤖 **Eve** (Dark Factory)'
export const PLAN_MARKER = '<!-- dark-factory:plan -->'
export const MIN_RATE_LIMIT_BACKOFF_MS = 1_000
export const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60_000

export class GitHubSourceError extends Error {
  readonly status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'GitHubSourceError'
    this.status = status
  }
}

export type GitHubUserLike = { login?: string | null; type?: string | null } | null | undefined

export type GitHubCommentLike = { user?: GitHubUserLike; body?: string | null }

export type RateLimitBackoffResult =
  { rateLimited: true; retryAfterMs: number } | { rateLimited: false }

export function isBotAuthor(user: GitHubUserLike): boolean {
  if (!user) {
    return true
  }

  if (typeof user.login !== 'string' || user.login.trim().length === 0) {
    return true
  }

  if (typeof user.type === 'string' && user.type.trim().toLowerCase() === 'bot') {
    return true
  }

  if (user.login.trim().toLowerCase().endsWith('[bot]')) {
    return true
  }

  return false
}

export function isFactoryBotComment(comment: GitHubCommentLike): boolean {
  if (isBotAuthor(comment.user)) {
    return true
  }

  const body = comment.body ?? ''
  if (body.trimStart().startsWith(EVE_COMMENT_PREFIX)) {
    return true
  }

  if (body.includes(PLAN_MARKER)) {
    return true
  }

  return false
}

export function parseRateLimitBackoff(
  status: number,
  headers: Pick<Headers, 'get'>,
  now: Date = new Date(),
  responseText?: string,
): RateLimitBackoffResult {
  const retryAfter = headers.get('retry-after')
  const remaining = headers.get('x-ratelimit-remaining')
  const reset = headers.get('x-ratelimit-reset')

  let isRateLimited = false
  if (status === 429) {
    isRateLimited = true
  } else if (status === 403) {
    const hasRetryAfter = retryAfter !== null && retryAfter.trim() !== ''
    const isRemainingZero = remaining?.trim() === '0'
    const hasResetWithoutRemaining = remaining === null && reset !== null && reset.trim() !== ''
    const hasRateLimitMessage = Boolean(responseText && /rate limit/i.test(responseText))

    isRateLimited =
      hasRetryAfter || isRemainingZero || hasResetWithoutRemaining || hasRateLimitMessage
  }

  if (!isRateLimited) {
    return { rateLimited: false }
  }

  let rawMs: number | null = null

  if (retryAfter !== null) {
    const trimmed = retryAfter.trim()
    if (/^\d+$/.test(trimmed)) {
      rawMs = Number(trimmed) * 1_000
    } else if (trimmed.length > 0) {
      const parsed = Date.parse(trimmed)
      if (Number.isFinite(parsed)) {
        rawMs = parsed - now.getTime()
      }
    }
  }

  if (rawMs === null && reset !== null) {
    const trimmed = reset.trim()
    if (/^\d+$/.test(trimmed)) {
      rawMs = Number(trimmed) * 1_000 - now.getTime()
    }
  }

  const backoffMs = rawMs === null ? DEFAULT_RATE_LIMIT_BACKOFF_MS : rawMs
  return {
    rateLimited: true,
    retryAfterMs: Math.max(MIN_RATE_LIMIT_BACKOFF_MS, Math.ceil(backoffMs)),
  }
}

export function extractIssueNumberFromUrl(issueUrl: string): number | null {
  const match = /\/issues\/(\d+)$/.exec(issueUrl.trim())
  if (!match) {
    return null
  }

  const num = Number(match[1])
  if (num > 0 && Number.isSafeInteger(num)) {
    return num
  }

  return null
}
