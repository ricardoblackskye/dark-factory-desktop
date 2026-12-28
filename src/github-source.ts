import { DEFAULT_GITHUB_API_URL } from './github-auth.js'
import { APP_VERSION } from './index.js'
import { redactSecrets } from './logger.js'
import type { IssueSource, PollResult, SourceEvent, SourceNotification } from './source.js'

export const TRIGGER_LABEL = 'dark-factory'
export const PARKED_LABEL = 'needs-answer'
export const BLOCKED_LABELS = new Set(['blocked', 'dark-factory-blocked'])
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

function extractHumanLogin(user: GitHubUserLike): string | null {
  if (!user) {
    return null
  }

  if (typeof user.login !== 'string') {
    return null
  }

  const trimmed = user.login.trim()
  if (trimmed.length === 0) {
    return null
  }

  if (typeof user.type === 'string' && user.type.trim().toLowerCase() === 'bot') {
    return null
  }

  if (trimmed.toLowerCase().endsWith('[bot]')) {
    return null
  }

  return trimmed
}

export function isBotAuthor(user: GitHubUserLike): boolean {
  return extractHumanLogin(user) === null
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

export interface GitHubSourceOptions {
  token?: string
  fetchImpl?: typeof fetch
  apiBaseUrl?: string
  now?: () => Date
  initialSince?: string
}

interface EndpointCursor {
  since?: string
  etag?: string
  seenAtSince: Set<string>
}

interface BoundaryItem {
  timestamp: string
  key: string
}

interface RepoState {
  issues: EndpointCursor
  comments: EndpointCursor
  knownParkedIssues: Set<number>
  knownBlockedIssues: Set<number>
}

interface GitHubIssueItem {
  number?: unknown
  body?: unknown
  user?: GitHubUserLike
  labels?: unknown
  pull_request?: unknown
  created_at?: unknown
  updated_at?: unknown
}

interface GitHubCommentItem {
  id?: unknown
  issue_url?: unknown
  body?: unknown
  user?: GitHubUserLike
  created_at?: unknown
  updated_at?: unknown
}

type FetchArrayResult =
  | { kind: 'ok'; items: unknown[]; etag?: string }
  | { kind: 'not-modified' }
  | { kind: 'rate-limited'; retryAfterMs: number }

const REPO_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/

function parseRepo(repo: string): { owner: string; repoName: string; normalizedRepo: string } {
  const trimmed = repo.trim()
  const parts = trimmed.split('/')
  if (parts.length !== 2) {
    throw new GitHubSourceError(`Invalid repository "${repo}". Expected "owner/repo".`)
  }

  const [owner, repoName] = parts
  const isValidSegment = (segment: string): boolean =>
    segment.length > 0 && segment !== '.' && segment !== '..' && REPO_SEGMENT_PATTERN.test(segment)

  if (!isValidSegment(owner) || !isValidSegment(repoName)) {
    throw new GitHubSourceError(`Invalid repository "${repo}". Expected "owner/repo".`)
  }

  return { owner, repoName, normalizedRepo: `${owner}/${repoName}` }
}

function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseErrorDetail(rawText: string): string {
  const trimmed = rawText.trim()
  if (trimmed.length === 0) {
    return ''
  }

  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown }
    if (typeof parsed?.message === 'string' && parsed.message.trim().length > 0) {
      return parsed.message.trim()
    }
  } catch {
    // Fall back to raw response body text.
  }

  return trimmed
}

function buildHeaders(
  trimmedToken: string | undefined,
  etag: string | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `dark-factory-desktop/${APP_VERSION}`,
    'X-GitHub-Api-Version': '2022-11-28',
  }

  if (trimmedToken) {
    headers.Authorization = `Bearer ${trimmedToken}`
  }

  if (etag) {
    headers['If-None-Match'] = etag
  }

  return headers
}

function compareIsoTimestamps(a: string, b: string): number {
  const parsedA = Date.parse(a)
  const parsedB = Date.parse(b)
  if (Number.isFinite(parsedA) && Number.isFinite(parsedB)) {
    return parsedA - parsedB
  }

  return a.localeCompare(b)
}

function advanceCursor(
  cursor: EndpointCursor,
  timestamps: string[],
  boundaryItems: BoundaryItem[],
  responseEtag: string | undefined,
): EndpointCursor {
  let maxTimestamp: string | undefined
  for (const ts of timestamps) {
    if (!maxTimestamp || compareIsoTimestamps(ts, maxTimestamp) > 0) {
      maxTimestamp = ts
    }
  }

  if (maxTimestamp && (!cursor.since || compareIsoTimestamps(maxTimestamp, cursor.since) > 0)) {
    const seenAtSince = new Set<string>()
    for (const item of boundaryItems) {
      if (item.timestamp === maxTimestamp) {
        seenAtSince.add(item.key)
      }
    }
    return { since: maxTimestamp, seenAtSince }
  }

  const seenAtSince = new Set<string>(cursor.seenAtSince)
  if (cursor.since) {
    for (const item of boundaryItems) {
      if (item.timestamp === cursor.since) {
        seenAtSince.add(item.key)
      }
    }
  }

  return {
    since: cursor.since,
    etag: responseEtag ?? cursor.etag,
    seenAtSince,
  }
}

function extractLabelNames(labels: unknown): Set<string> {
  const names = new Set<string>()
  if (!Array.isArray(labels)) {
    return names
  }

  for (const label of labels) {
    if (typeof label === 'string') {
      const normalized = label.trim().toLowerCase()
      if (normalized.length > 0) {
        names.add(normalized)
      }
    } else if (label && typeof label === 'object') {
      const candidate = (label as { name?: unknown }).name
      if (typeof candidate === 'string') {
        const normalized = candidate.trim().toLowerCase()
        if (normalized.length > 0) {
          names.add(normalized)
        }
      }
    }
  }

  return names
}

function pickNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value
    }
  }
  return undefined
}

function hasBlockedLabel(labelNames: Set<string>): boolean {
  for (const label of BLOCKED_LABELS) {
    if (labelNames.has(label)) {
      return true
    }
  }
  return false
}

function extractQuestionSummary(body: string): string {
  const trimmed = body.trimStart()
  const withoutPrefix = trimmed.startsWith(EVE_COMMENT_PREFIX)
    ? trimmed.slice(EVE_COMMENT_PREFIX.length)
    : trimmed

  for (const rawLine of withoutPrefix.split(/\r?\n/)) {
    const cleaned = rawLine
      .trim()
      .replace(/^[-—–:|]+\s*/, '')
      .replace(/^#+\s*/, '')
      .trim()
    if (cleaned.length > 0 && !cleaned.startsWith('<!--')) {
      return cleaned
    }
  }

  return 'Eve posted a question.'
}

async function fetchEndpointArray(
  url: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  now: () => Date,
  secrets: string[],
): Promise<FetchArrayResult> {
  let response: Response
  try {
    response = await fetchImpl(url, { method: 'GET', headers })
  } catch (error) {
    throw new GitHubSourceError(
      redactSecrets(`Failed to reach GitHub API: ${extractErrorMessage(error)}`, secrets),
    )
  }

  if (response.status === 304) {
    return { kind: 'not-modified' }
  }

  if (!response.ok) {
    let rawText = ''
    try {
      rawText = await response.text()
    } catch {
      rawText = ''
    }

    const backoff = parseRateLimitBackoff(response.status, response.headers, now(), rawText)
    if (backoff.rateLimited) {
      return { kind: 'rate-limited', retryAfterMs: backoff.retryAfterMs }
    }

    const detail = parseErrorDetail(rawText)
    const baseMessage = `GitHub API returned HTTP ${response.status}.`
    const fullMessage = detail.length > 0 ? `${baseMessage} ${detail}` : baseMessage
    throw new GitHubSourceError(redactSecrets(fullMessage, secrets), response.status)
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch (error) {
    throw new GitHubSourceError(
      redactSecrets(`GitHub API returned invalid JSON: ${extractErrorMessage(error)}`, secrets),
      response.status,
    )
  }

  if (!Array.isArray(payload)) {
    throw new GitHubSourceError(
      redactSecrets('GitHub API returned unexpected non-array JSON payload.', secrets),
      response.status,
    )
  }

  return {
    kind: 'ok',
    items: payload,
    etag: response.headers.get('etag') ?? undefined,
  }
}

export function createGitHubSource(options: GitHubSourceOptions = {}): IssueSource {
  const rawToken = options.token
  const trimmedToken = rawToken?.trim()
  const activeToken = trimmedToken && trimmedToken.length > 0 ? trimmedToken : undefined
  const secrets = [rawToken ?? '', activeToken ?? ''].filter((value) => value.length > 0)

  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const baseUrl = (options.apiBaseUrl ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, '')
  const now = options.now ?? (() => new Date())
  const initialSince = options.initialSince?.trim()
  const defaultSince = initialSince && initialSince.length > 0 ? initialSince : undefined

  const repoStates = new Map<string, RepoState>()

  function getOrCreateRepoState(key: string): RepoState {
    let state = repoStates.get(key)
    if (!state) {
      state = {
        issues: { since: defaultSince, seenAtSince: new Set<string>() },
        comments: { since: defaultSince, seenAtSince: new Set<string>() },
        knownParkedIssues: new Set<number>(),
        knownBlockedIssues: new Set<number>(),
      }
      repoStates.set(key, state)
    }
    return state
  }

  return {
    name: 'github',

    async poll(repo: string): Promise<PollResult> {
      const { owner, repoName, normalizedRepo } = parseRepo(repo)
      const stateKey = normalizedRepo.toLowerCase()
      const repoState = getOrCreateRepoState(stateKey)

      let nextIssuesCursor: EndpointCursor = {
        since: repoState.issues.since,
        etag: repoState.issues.etag,
        seenAtSince: new Set<string>(repoState.issues.seenAtSince),
      }
      let nextCommentsCursor: EndpointCursor = {
        since: repoState.comments.since,
        etag: repoState.comments.etag,
        seenAtSince: new Set<string>(repoState.comments.seenAtSince),
      }
      const nextParkedIssues = new Set<number>(repoState.knownParkedIssues)
      const nextBlockedIssues = new Set<number>(repoState.knownBlockedIssues)
      const events: SourceEvent[] = []
      const notifications: SourceNotification[] = []

      const encodedOwner = encodeURIComponent(owner)
      const encodedRepo = encodeURIComponent(repoName)

      // Step 1: Poll /repos/{owner}/{repo}/issues
      const issuesQuery = new URLSearchParams({
        state: 'open',
        sort: 'updated',
        direction: 'asc',
        per_page: '100',
      })
      if (nextIssuesCursor.since) {
        issuesQuery.set('since', nextIssuesCursor.since)
      }

      const issuesUrl = `${baseUrl}/repos/${encodedOwner}/${encodedRepo}/issues?${issuesQuery.toString()}`
      const issuesResult = await fetchEndpointArray(
        issuesUrl,
        buildHeaders(activeToken, nextIssuesCursor.etag),
        fetchImpl,
        now,
        secrets,
      )

      if (issuesResult.kind === 'rate-limited') {
        return { events: [], rateLimited: true, retryAfterMs: issuesResult.retryAfterMs }
      }

      if (issuesResult.kind === 'ok') {
        const issueTimestamps: string[] = []
        const issueBoundaryItems: BoundaryItem[] = []
        for (const rawItem of issuesResult.items) {
          if (!rawItem || typeof rawItem !== 'object') {
            continue
          }

          const item = rawItem as GitHubIssueItem
          const updatedAt = pickNonEmptyString(item.updated_at, item.created_at)
          if (updatedAt) {
            issueTimestamps.push(updatedAt)
          }

          if (item.pull_request !== undefined && item.pull_request !== null) {
            continue
          }

          if (
            typeof item.number !== 'number' ||
            !Number.isSafeInteger(item.number) ||
            item.number <= 0
          ) {
            continue
          }

          const itemTimestamp = updatedAt ?? ''
          const boundaryKey = `${item.number}:${itemTimestamp}`
          if (updatedAt) {
            issueBoundaryItems.push({ timestamp: updatedAt, key: boundaryKey })
          }

          const labelNames = extractLabelNames(item.labels)
          const isParked = labelNames.has(PARKED_LABEL)
          if (isParked) {
            nextParkedIssues.add(item.number)
          } else {
            nextParkedIssues.delete(item.number)
          }

          const isBoundaryDuplicate =
            updatedAt !== undefined &&
            updatedAt === nextIssuesCursor.since &&
            nextIssuesCursor.seenAtSince.has(boundaryKey)

          const isBlocked = labelNames.has(TRIGGER_LABEL) && hasBlockedLabel(labelNames)
          if (isBlocked) {
            if (!nextBlockedIssues.has(item.number) && !isBoundaryDuplicate) {
              notifications.push({
                kind: 'run-blocked',
                repo: normalizedRepo,
                issue: item.number,
                commentId: null,
                summary: 'Issue is marked blocked.',
                timestamp: updatedAt ?? now().toISOString(),
              })
            }
            nextBlockedIssues.add(item.number)
          } else {
            nextBlockedIssues.delete(item.number)
          }

          const author = extractHumanLogin(item.user)
          if (labelNames.has(TRIGGER_LABEL) && !isParked && author !== null) {
            if (!isBoundaryDuplicate) {
              events.push({
                type: 'issue-labelled',
                label: TRIGGER_LABEL,
                repo: normalizedRepo,
                issue: item.number,
                commentId: null,
                author,
                body: typeof item.body === 'string' ? item.body : '',
                timestamp: updatedAt ?? now().toISOString(),
              })
            }
          }
        }

        nextIssuesCursor = advanceCursor(
          nextIssuesCursor,
          issueTimestamps,
          issueBoundaryItems,
          issuesResult.etag,
        )
      }

      // Step 2: Poll /repos/{owner}/{repo}/issues/comments ONLY when parked issues exist
      if (nextParkedIssues.size > 0) {
        const commentsQuery = new URLSearchParams({
          sort: 'updated',
          direction: 'asc',
          per_page: '100',
        })
        if (nextCommentsCursor.since) {
          commentsQuery.set('since', nextCommentsCursor.since)
        }

        const commentsUrl = `${baseUrl}/repos/${encodedOwner}/${encodedRepo}/issues/comments?${commentsQuery.toString()}`
        const commentsResult = await fetchEndpointArray(
          commentsUrl,
          buildHeaders(activeToken, nextCommentsCursor.etag),
          fetchImpl,
          now,
          secrets,
        )

        if (commentsResult.kind === 'rate-limited') {
          return { events: [], rateLimited: true, retryAfterMs: commentsResult.retryAfterMs }
        }

        if (commentsResult.kind === 'ok') {
          const commentTimestamps: string[] = []
          const commentBoundaryItems: BoundaryItem[] = []
          for (const rawComment of commentsResult.items) {
            if (!rawComment || typeof rawComment !== 'object') {
              continue
            }

            const comment = rawComment as GitHubCommentItem
            const updatedAt = pickNonEmptyString(comment.updated_at, comment.created_at)
            if (updatedAt) {
              commentTimestamps.push(updatedAt)
            }

            const hasValidCommentId =
              (typeof comment.id === 'number' && Number.isFinite(comment.id)) ||
              (typeof comment.id === 'string' && comment.id.trim().length > 0)
            if (!hasValidCommentId) {
              continue
            }

            const commentKey = String(comment.id)
            if (updatedAt) {
              commentBoundaryItems.push({ timestamp: updatedAt, key: commentKey })
            }

            const issueUrl = typeof comment.issue_url === 'string' ? comment.issue_url : ''
            const issueNumber = extractIssueNumberFromUrl(issueUrl)
            if (issueNumber === null || !nextParkedIssues.has(issueNumber)) {
              continue
            }

            const body = typeof comment.body === 'string' ? comment.body : ''
            const isBoundaryDuplicate =
              updatedAt !== undefined &&
              updatedAt === nextCommentsCursor.since &&
              nextCommentsCursor.seenAtSince.has(commentKey)
            const timestamp =
              pickNonEmptyString(comment.created_at, comment.updated_at) ?? now().toISOString()

            if (!isBoundaryDuplicate) {
              if (body.includes(PLAN_MARKER)) {
                notifications.push({
                  kind: 'plan-ready',
                  repo: normalizedRepo,
                  issue: issueNumber,
                  commentId: commentKey,
                  summary: 'Plan ready and awaiting approval.',
                  timestamp,
                })
              } else if (body.trimStart().startsWith(EVE_COMMENT_PREFIX)) {
                notifications.push({
                  kind: 'question',
                  repo: normalizedRepo,
                  issue: issueNumber,
                  commentId: commentKey,
                  summary: extractQuestionSummary(body),
                  timestamp,
                })
              }
            }

            const author = extractHumanLogin(comment.user)
            if (author === null) {
              continue
            }

            if (isFactoryBotComment({ user: comment.user, body })) {
              continue
            }

            if (isBoundaryDuplicate) {
              continue
            }

            events.push({
              type: 'comment-created',
              repo: normalizedRepo,
              issue: issueNumber,
              commentId: commentKey,
              author,
              body,
              timestamp,
            })
          }

          nextCommentsCursor = advanceCursor(
            nextCommentsCursor,
            commentTimestamps,
            commentBoundaryItems,
            commentsResult.etag,
          )
        }
      }

      // Atomic commit of cursors and tracked issue sets
      repoState.issues = nextIssuesCursor
      repoState.comments = nextCommentsCursor
      repoState.knownParkedIssues = nextParkedIssues
      repoState.knownBlockedIssues = nextBlockedIssues

      return notifications.length > 0 ? { events, notifications } : { events }
    },
  }
}
