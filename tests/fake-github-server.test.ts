import { afterEach, describe, expect, it } from 'vitest'
import { verifyGitHubToken } from '../src/github-auth.js'
import { createGitHubSource, GitHubSourceError } from '../src/github-source.js'
import {
  createFakeGitHubServer,
  loadGitHubFixture,
  type FakeGitHubServer,
} from './helpers/fake-github-server.js'

const TEST_TOKEN = ['ghp', 'test1234567890'].join('_')

describe('fake-github-server over real HTTP', () => {
  let server: FakeGitHubServer | undefined

  afterEach(async () => {
    if (server) {
      await server.close()
      server = undefined
    }
  })

  it('emits issue-labelled for #42, drops PR #43 and bot #45, and tracks parked #44', async () => {
    server = await createFakeGitHubServer()
    server.setIssues('acme/widget', loadGitHubFixture<unknown[]>('issues-labelled.json'))

    const source = createGitHubSource({
      token: TEST_TOKEN,
      apiBaseUrl: server.url,
    })

    const result = await source.poll('acme/widget')

    expect(result.rateLimited).toBeUndefined()
    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toMatchObject({
      type: 'issue-labelled',
      label: 'dark-factory',
      repo: 'acme/widget',
      issue: 42,
      commentId: null,
      author: 'alice',
    })

    const paths = server.requests.map((request) => request.path)
    expect(paths).toEqual(['/repos/acme/widget/issues', '/repos/acme/widget/issues/comments'])
  })

  it('emits single human comment-created 9001, drops bot comments, and returns Eve question and plan-ready notifications', async () => {
    server = await createFakeGitHubServer()
    server.setIssues('acme/widget', loadGitHubFixture<unknown[]>('issues-parked.json'))
    server.setComments('acme/widget', loadGitHubFixture<unknown[]>('comments-human-and-bot.json'))

    const source = createGitHubSource({
      token: TEST_TOKEN,
      apiBaseUrl: server.url,
    })

    const result = await source.poll('acme/widget')

    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toMatchObject({
      type: 'comment-created',
      repo: 'acme/widget',
      issue: 44,
      commentId: '9001',
      author: 'alice',
      body: 'Approved — please proceed with the plan.',
    })

    expect(result.notifications).toHaveLength(2)
    expect(result.notifications).toEqual([
      expect.objectContaining({
        kind: 'question',
        repo: 'acme/widget',
        issue: 44,
        commentId: '9004',
        summary: 'Status update',
      }),
      expect.objectContaining({
        kind: 'plan-ready',
        repo: 'acme/widget',
        issue: 44,
        commentId: '9005',
        summary: 'Plan ready and awaiting approval.',
      }),
    ])
  })

  it('sends If-None-Match and receives 304 Not Modified on repeat poll with ETag', async () => {
    server = await createFakeGitHubServer()
    const labelledIssues = loadGitHubFixture<Array<{ number: number }>>('issues-labelled.json')
    const singleIssue = labelledIssues.filter((item) => item.number === 42)
    server.setIssues('acme/widget', singleIssue, '"issues-etag-v1"')

    const source = createGitHubSource({
      token: TEST_TOKEN,
      apiBaseUrl: server.url,
      initialSince: '2026-12-22T10:00:00Z',
    })

    const firstPoll = await source.poll('acme/widget')
    expect(firstPoll.events).toHaveLength(1)
    expect(firstPoll.events[0]?.issue).toBe(42)

    const secondPoll = await source.poll('acme/widget')
    expect(secondPoll.events).toEqual([])
    expect(secondPoll.rateLimited).toBeUndefined()

    const issueRequests = server.requests.filter(
      (request) => request.path === '/repos/acme/widget/issues',
    )
    expect(issueRequests).toHaveLength(2)
    expect(issueRequests[0]?.headers['if-none-match']).toBeUndefined()
    expect(issueRequests[1]?.headers['if-none-match']).toBe('"issues-etag-v1"')
  })

  it('handles 429 Too Many Requests with Retry-After without advancing cursors', async () => {
    server = await createFakeGitHubServer()
    server.setIssues('acme/widget', loadGitHubFixture<unknown[]>('issues-labelled.json'))
    server.queueError('/repos/acme/widget/issues', {
      status: 429,
      body: loadGitHubFixture('rate-limit-429.json'),
      headers: { 'Retry-After': '45' },
      times: 1,
    })

    const source = createGitHubSource({
      token: TEST_TOKEN,
      apiBaseUrl: server.url,
    })

    const limitedResult = await source.poll('acme/widget')
    expect(limitedResult).toEqual({
      events: [],
      rateLimited: true,
      retryAfterMs: 45_000,
    })

    const cleanResult = await source.poll('acme/widget')
    expect(cleanResult.rateLimited).toBeUndefined()
    expect(cleanResult.events).toHaveLength(1)
    expect(cleanResult.events[0]).toMatchObject({
      type: 'issue-labelled',
      issue: 42,
    })
  })

  it('throws GitHubSourceError with status 500 on 500 Internal Server Error and recovers on next poll', async () => {
    server = await createFakeGitHubServer()
    server.setIssues('acme/widget', loadGitHubFixture<unknown[]>('issues-labelled.json'))
    server.queueError('/repos/acme/widget/issues', {
      status: 500,
      body: loadGitHubFixture('server-error-500.json'),
      times: 1,
    })

    const source = createGitHubSource({
      token: TEST_TOKEN,
      apiBaseUrl: server.url,
    })

    await expect(source.poll('acme/widget')).rejects.toSatisfy(
      (error: unknown) => error instanceof GitHubSourceError && error.status === 500,
    )

    const recovered = await source.poll('acme/widget')
    expect(recovered.events).toHaveLength(1)
    expect(recovered.events[0]).toMatchObject({
      type: 'issue-labelled',
      issue: 42,
    })
  })

  it('verifies GET /user via verifyGitHubToken over real HTTP with Bearer header', async () => {
    server = await createFakeGitHubServer()
    server.setUser({ login: 'alice', id: 1 })

    const authResult = await verifyGitHubToken(TEST_TOKEN, {
      apiBaseUrl: server.url,
    })

    expect(authResult).toEqual({
      ok: true,
      login: 'alice',
      name: null,
    })

    expect(server.requests).toHaveLength(1)
    expect(server.requests[0]).toMatchObject({
      method: 'GET',
      path: '/user',
    })
    expect(server.requests[0]?.headers.authorization).toBe(`Bearer ${TEST_TOKEN}`)
  })
})
