import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_GITHUB_API_URL, verifyGitHubToken } from '../src/github-auth.js'
import { APP_VERSION } from '../src/index.js'
import { REDACTED } from '../src/logger.js'

function makeCanaryToken(suffix = 'CanarySecretTokenValue9876543210'): string {
  return ['ghp', suffix].join('_')
}

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('DEFAULT_GITHUB_API_URL', () => {
  it('defaults to the public GitHub REST API base URL', () => {
    expect(DEFAULT_GITHUB_API_URL).toBe('https://api.github.com')
  })
})

describe('verifyGitHubToken', () => {
  it.each(['', '   ', '\t\n'])(
    'rejects empty or whitespace-only token without calling fetch: %j',
    async (emptyToken) => {
      const fetchImpl = vi.fn<typeof fetch>()

      const result = await verifyGitHubToken(emptyToken, { fetchImpl })

      expect(result).toEqual({ ok: false, message: 'GitHub token is empty.' })
      expect(fetchImpl).not.toHaveBeenCalled()
    },
  )

  it('sends GET /user with expected headers and returns login and name on 200', async () => {
    const token = makeCanaryToken()
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      createJsonResponse({ login: 'alice', name: 'Alice Example' }, 200),
    )

    const result = await verifyGitHubToken(`  ${token}\n`, { fetchImpl })

    expect(result).toEqual({ ok: true, login: 'alice', name: 'Alice Example' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe('https://api.github.com/user')
    expect(init?.method).toBe('GET')

    const headers = new Headers(init?.headers)
    expect(headers.get('authorization')).toBe(`Bearer ${token}`)
    expect(headers.get('accept')).toBe('application/vnd.github+json')
    expect(headers.get('user-agent')).toBe(`dark-factory-desktop/${APP_VERSION}`)
    expect(headers.get('x-github-api-version')).toBe('2022-11-28')
  })

  it('strips trailing slashes from custom apiBaseUrl', async () => {
    const token = makeCanaryToken()
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      createJsonResponse({ login: 'enterprise-user', name: 'Enterprise User' }, 200),
    )

    const result = await verifyGitHubToken(token, {
      fetchImpl,
      apiBaseUrl: 'https://ghe.example.test/api/v3///',
    })

    expect(result).toEqual({ ok: true, login: 'enterprise-user', name: 'Enterprise User' })
    const [url] = fetchImpl.mock.calls[0]
    expect(url).toBe('https://ghe.example.test/api/v3/user')
  })

  it('normalizes null or missing name to null on 200', async () => {
    const token = makeCanaryToken()
    const fetchNull = vi.fn<typeof fetch>(async () =>
      createJsonResponse({ login: 'alice', name: null }, 200),
    )
    const fetchMissing = vi.fn<typeof fetch>(async () =>
      createJsonResponse({ login: 'alice' }, 200),
    )

    await expect(verifyGitHubToken(token, { fetchImpl: fetchNull })).resolves.toEqual({
      ok: true,
      login: 'alice',
      name: null,
    })
    await expect(verifyGitHubToken(token, { fetchImpl: fetchMissing })).resolves.toEqual({
      ok: true,
      login: 'alice',
      name: null,
    })
  })

  it('fails cleanly when 200 response has missing or empty login', async () => {
    const token = makeCanaryToken()
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      createJsonResponse({ login: '   ', name: 'Nobody' }, 200),
    )

    const result = await verifyGitHubToken(token, { fetchImpl })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(200)
      expect(result.message).not.toContain(token)
    }
  })

  it('fails cleanly and redacts secrets when 200 response contains invalid JSON', async () => {
    const token = makeCanaryToken('InvalidJsonCanary0123456789')
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(`not-json ${token}`, { status: 200 }),
    )

    const result = await verifyGitHubToken(token, { fetchImpl })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(200)
      expect(result.message).not.toContain(token)
    }
  })

  it('returns actionable message on 401 Unauthorized', async () => {
    const token = makeCanaryToken()
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      createJsonResponse({ message: 'Bad credentials' }, 401),
    )

    const result = await verifyGitHubToken(token, { fetchImpl })

    expect(result).toEqual({
      ok: false,
      status: 401,
      message:
        'GitHub rejected the token (401 Unauthorized). Check that your PAT is valid and not expired.',
    })
  })

  it('returns actionable message on 403 Forbidden', async () => {
    const token = makeCanaryToken()
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      createJsonResponse({ message: 'API rate limit exceeded' }, 403),
    )

    const result = await verifyGitHubToken(token, { fetchImpl })

    expect(result).toEqual({
      ok: false,
      status: 403,
      message: 'GitHub denied access (403 Forbidden). Check token permissions or rate limits.',
    })
  })

  it('redacts canary token if a 500 error response body echoes it', async () => {
    const token = makeCanaryToken('Echo500Canary0123456789')
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      createJsonResponse({ message: `Internal error for token ${token}` }, 500),
    )

    const result = await verifyGitHubToken(token, { fetchImpl })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(500)
      expect(result.message).toContain('500')
      expect(result.message).toContain(REDACTED)
      expect(result.message).not.toContain(token)
    }
  })

  it('handles plain-text, non-message JSON, and empty non-2xx error responses safely', async () => {
    const token = makeCanaryToken('PlainText502Canary0123456789')
    const fetchPlain = vi.fn<typeof fetch>(
      async () => new Response(`Bad Gateway echoing ${token}`, { status: 502 }),
    )
    const fetchJsonNoMessage = vi.fn<typeof fetch>(async () =>
      createJsonResponse({ error: `proxy failed for ${token}` }, 502),
    )
    const fetchEmpty = vi.fn<typeof fetch>(async () => new Response('', { status: 503 }))

    const plainResult = await verifyGitHubToken(token, { fetchImpl: fetchPlain })
    expect(plainResult.ok).toBe(false)
    if (!plainResult.ok) {
      expect(plainResult.status).toBe(502)
      expect(plainResult.message).toContain(REDACTED)
      expect(plainResult.message).not.toContain(token)
    }

    const jsonResult = await verifyGitHubToken(token, { fetchImpl: fetchJsonNoMessage })
    expect(jsonResult.ok).toBe(false)
    if (!jsonResult.ok) {
      expect(jsonResult.status).toBe(502)
      expect(jsonResult.message).toContain(REDACTED)
      expect(jsonResult.message).not.toContain(token)
    }

    const emptyResult = await verifyGitHubToken(token, { fetchImpl: fetchEmpty })
    expect(emptyResult.ok).toBe(false)
    if (!emptyResult.ok) {
      expect(emptyResult.status).toBe(503)
      expect(emptyResult.message).toContain('503')
      expect(emptyResult.message).not.toContain(token)
    }
  })

  it('handles response.text() failure on non-2xx responses safely', async () => {
    const token = makeCanaryToken()
    const badResponse = {
      ok: false,
      status: 504,
      text: vi.fn(async () => {
        throw new Error('stream closed')
      }),
    } as unknown as Response
    const fetchImpl = vi.fn<typeof fetch>(async () => badResponse)

    const result = await verifyGitHubToken(token, { fetchImpl })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(504)
      expect(result.message).toContain('504')
      expect(result.message).not.toContain(token)
    }
  })

  it('redacts canary token when fetch rejects with an Error or non-Error containing the token', async () => {
    const token = makeCanaryToken('NetworkRejectCanary0123456789')
    const fetchError = vi.fn<typeof fetch>(async () => {
      throw new Error(`ENOTFOUND while sending Bearer ${token}`)
    })
    const fetchString = vi.fn<typeof fetch>(async () => {
      throw `socket hang up with ${token}`
    })

    const errResult = await verifyGitHubToken(token, { fetchImpl: fetchError })
    expect(errResult.ok).toBe(false)
    if (!errResult.ok) {
      expect(errResult.status).toBeUndefined()
      expect(errResult.message).toContain('Failed to reach GitHub API:')
      expect(errResult.message).toContain(REDACTED)
      expect(errResult.message).not.toContain(token)
    }

    const strResult = await verifyGitHubToken(token, { fetchImpl: fetchString })
    expect(strResult.ok).toBe(false)
    if (!strResult.ok) {
      expect(strResult.message).toContain('Failed to reach GitHub API:')
      expect(strResult.message).toContain(REDACTED)
      expect(strResult.message).not.toContain(token)
    }
  })
})
