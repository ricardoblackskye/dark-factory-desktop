import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface RecordedGitHubRequest {
  method: string
  path: string
  query: Record<string, string>
  headers: Record<string, string | undefined>
}

export interface QueuedErrorResponse {
  status: number
  body?: unknown
  headers?: Record<string, string>
  times?: number
}

export interface FakeGitHubServer {
  readonly url: string
  readonly requests: readonly RecordedGitHubRequest[]
  setIssues(repo: string, items: unknown[], etag?: string): void
  setComments(repo: string, items: unknown[], etag?: string): void
  setUser(user: { login: string; id?: number } | null, status?: number): void
  queueError(pathPrefix: string, error: QueuedErrorResponse): void
  clearRequests(): void
  reset(): void
  close(): Promise<void>
}

interface StoredCollection {
  items: unknown[]
  etag?: string
}

interface QueuedErrorEntry {
  pathPrefix: string
  status: number
  body?: unknown
  headers?: Record<string, string>
  remaining: number
}

interface UserState {
  user: { login: string; id?: number } | null
  status: number
}

const ISSUES_ROUTE_PATTERN = /^\/repos\/([^/]+)\/([^/]+)\/issues(?:\/(comments))?$/

export function loadGitHubFixture<T = unknown>(fileName: string): T {
  const fixtureUrl = new URL(`../fixtures/github/${fileName}`, import.meta.url)
  return JSON.parse(readFileSync(fixtureUrl, 'utf8')) as T
}

function normalizeRepoKey(repo: string): string {
  return repo.trim().toLowerCase()
}

function normalizeHeaders(
  rawHeaders: IncomingMessage['headers'],
): Record<string, string | undefined> {
  const normalized: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(rawHeaders)) {
    const lowerKey = key.toLowerCase()
    if (Array.isArray(value)) {
      normalized[lowerKey] = value.join(', ')
    } else {
      normalized[lowerKey] = value
    }
  }
  return normalized
}

function filterItemsBySince(items: unknown[], sinceMs: number): unknown[] {
  return items.filter((item) => {
    if (!item || typeof item !== 'object') {
      return false
    }
    const record = item as { updated_at?: unknown; created_at?: unknown }
    const timestamp =
      typeof record.updated_at === 'string'
        ? record.updated_at
        : typeof record.created_at === 'string'
          ? record.created_at
          : null
    if (timestamp === null) {
      return false
    }
    const parsed = Date.parse(timestamp)
    return Number.isFinite(parsed) && parsed >= sinceMs
  })
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...extraHeaders,
  }
  res.writeHead(status, headers)
  res.end(JSON.stringify(body))
}

export async function createFakeGitHubServer(): Promise<FakeGitHubServer> {
  const recordedRequests: RecordedGitHubRequest[] = []
  const issuesByRepo = new Map<string, StoredCollection>()
  const commentsByRepo = new Map<string, StoredCollection>()
  const errorQueue: QueuedErrorEntry[] = []
  let userState: UserState = { user: null, status: 401 }

  const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    const method = (req.method ?? 'GET').toUpperCase()
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = parsedUrl.pathname
    const query: Record<string, string> = {}
    for (const [key, value] of parsedUrl.searchParams.entries()) {
      query[key] = value
    }
    const headers = normalizeHeaders(req.headers)

    recordedRequests.push({
      method,
      path: pathname,
      query,
      headers,
    })

    const queuedIndex = errorQueue.findIndex(
      (entry) => pathname === entry.pathPrefix || pathname.startsWith(entry.pathPrefix),
    )
    if (queuedIndex !== -1) {
      const entry = errorQueue[queuedIndex]
      if (entry.remaining !== Number.POSITIVE_INFINITY) {
        entry.remaining -= 1
        if (entry.remaining <= 0) {
          errorQueue.splice(queuedIndex, 1)
        }
      }
      sendJson(res, entry.status, entry.body ?? { message: 'Error' }, entry.headers)
      return
    }

    if (method === 'GET' && pathname === '/user') {
      if (userState.user !== null) {
        sendJson(res, userState.status, userState.user)
      } else {
        sendJson(res, userState.status, { message: 'Bad credentials' })
      }
      return
    }

    if (method === 'GET') {
      const match = ISSUES_ROUTE_PATTERN.exec(pathname)
      if (match) {
        const owner = decodeURIComponent(match[1])
        const repoName = decodeURIComponent(match[2])
        const isComments = match[3] === 'comments'
        const repoKey = normalizeRepoKey(`${owner}/${repoName}`)
        const stored = (isComments ? commentsByRepo : issuesByRepo).get(repoKey) ?? { items: [] }

        if (stored.etag && headers['if-none-match'] === stored.etag) {
          res.writeHead(304, { ETag: stored.etag })
          res.end()
          return
        }

        let items = stored.items
        const sinceParam = parsedUrl.searchParams.get('since')
        if (sinceParam !== null) {
          const sinceMs = Date.parse(sinceParam)
          if (Number.isFinite(sinceMs)) {
            items = filterItemsBySince(items, sinceMs)
          }
        }

        const extraHeaders = stored.etag ? { ETag: stored.etag } : undefined
        sendJson(res, 200, items, extraHeaders)
        return
      }
    }

    sendJson(res, 404, { message: 'Not Found' })
  }

  const server = createServer(handleRequest)

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening)
      reject(err)
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, '127.0.0.1')
  })

  const address = server.address() as AddressInfo
  const url = `http://127.0.0.1:${address.port}`
  let closePromise: Promise<void> | undefined

  return {
    get url(): string {
      return url
    },

    get requests(): readonly RecordedGitHubRequest[] {
      return recordedRequests
    },

    setIssues(repo: string, items: unknown[], etag?: string): void {
      issuesByRepo.set(normalizeRepoKey(repo), { items: [...items], etag })
    },

    setComments(repo: string, items: unknown[], etag?: string): void {
      commentsByRepo.set(normalizeRepoKey(repo), { items: [...items], etag })
    },

    setUser(user: { login: string; id?: number } | null, status?: number): void {
      userState = {
        user,
        status: status ?? (user !== null ? 200 : 401),
      }
    },

    queueError(pathPrefix: string, error: QueuedErrorResponse): void {
      const remaining = error.times ?? 1
      if (remaining <= 0) {
        return
      }
      errorQueue.push({
        pathPrefix,
        status: error.status,
        body: error.body,
        headers: error.headers,
        remaining,
      })
    },

    clearRequests(): void {
      recordedRequests.length = 0
    },

    reset(): void {
      issuesByRepo.clear()
      commentsByRepo.clear()
      errorQueue.length = 0
      recordedRequests.length = 0
      userState = { user: null, status: 401 }
    },

    close(): Promise<void> {
      if (!closePromise) {
        closePromise = new Promise<void>((resolve, reject) => {
          server.closeAllConnections?.()
          server.close((err) => (err ? reject(err) : resolve()))
        })
      }
      return closePromise
    },
  }
}
