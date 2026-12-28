import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { FactoryRunCompletedResult } from '../src/factory-runner.js'
import { createSafeLogger, REDACTED } from '../src/logger.js'
import {
  buildIssueUrl,
  classifyRunOutcome,
  createNotificationDispatcher,
  DEFAULT_GITHUB_WEB_URL,
  DEFAULT_MAX_SEEN_NOTIFICATION_KEYS,
  formatNotification,
  isSafeExternalIssueUrl,
  MAX_RECENT_NOTIFICATIONS,
  resolveLogsDir,
  type FactoryNotification,
} from '../src/notifications.js'

function makeCompletedResult(
  overrides: Partial<FactoryRunCompletedResult> = {},
): FactoryRunCompletedResult {
  return {
    status: 'completed',
    ok: true,
    exitCode: 0,
    signal: null,
    logPath: '/logs/acme/widget/42-2026-04-01.log',
    durationMs: 1200,
    repo: 'acme/widget',
    issue: 42,
    mode: 'start',
    ...overrides,
  }
}

describe('notifications constants', () => {
  it('exports expected default constants', () => {
    expect(DEFAULT_GITHUB_WEB_URL).toBe('https://github.com')
    expect(DEFAULT_MAX_SEEN_NOTIFICATION_KEYS).toBe(500)
    expect(MAX_RECENT_NOTIFICATIONS).toBe(20)
  })
})

describe('isSafeExternalIssueUrl and buildIssueUrl', () => {
  it('accepts valid https GitHub and GitHub Enterprise issue URLs', () => {
    expect(isSafeExternalIssueUrl('https://github.com/acme/widget/issues/42')).toBe(true)
    expect(isSafeExternalIssueUrl('https://github.com/acme/widget/issues/42/')).toBe(true)
    expect(isSafeExternalIssueUrl('https://ghe.example.com/org-1/repo.name/issues/109')).toBe(true)
  })

  it('rejects non-https protocols, credentials, non-issue paths, and malformed URLs', () => {
    expect(isSafeExternalIssueUrl('http://github.com/acme/widget/issues/42')).toBe(false)
    expect(isSafeExternalIssueUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeExternalIssueUrl('file:///etc/passwd')).toBe(false)
    expect(isSafeExternalIssueUrl('data:text/html,<h1>hi</h1>')).toBe(false)
    const basicAuthIssueUrl = [
      'https://',
      'user',
      ':',
      'pass',
      '@github.com/acme/widget/issues/42',
    ].join('')
    expect(isSafeExternalIssueUrl(basicAuthIssueUrl)).toBe(false)
    expect(isSafeExternalIssueUrl('https://user@github.com/acme/widget/issues/42')).toBe(false)
    expect(isSafeExternalIssueUrl('https://github.com/acme/widget/pull/42')).toBe(false)
    expect(isSafeExternalIssueUrl('https://github.com/acme/widget/issues/abc')).toBe(false)
    expect(isSafeExternalIssueUrl('https://github.com/acme/widget')).toBe(false)
    expect(isSafeExternalIssueUrl('not a url')).toBe(false)
    expect(isSafeExternalIssueUrl('')).toBe(false)
  })

  it('builds valid issue URLs for default GitHub and custom GHE base URLs', () => {
    expect(buildIssueUrl('acme/widget', 42)).toBe('https://github.com/acme/widget/issues/42')
    expect(buildIssueUrl('  acme/widget  ', 7, 'https://ghe.internal.example///')).toBe(
      'https://ghe.internal.example/acme/widget/issues/7',
    )
  })

  it('rejects invalid repos, path traversal, non-positive issue numbers, and unsafe base URLs', () => {
    expect(() => buildIssueUrl('invalid-repo', 1)).toThrow()
    expect(() => buildIssueUrl('../widget', 1)).toThrow()
    expect(() => buildIssueUrl('acme/..', 1)).toThrow()
    expect(() => buildIssueUrl('./widget', 1)).toThrow()
    expect(() => buildIssueUrl('acme/.', 1)).toThrow()
    expect(() => buildIssueUrl('acme/widget/extra', 1)).toThrow()
    expect(() => buildIssueUrl('acme/widget', 0)).toThrow()
    expect(() => buildIssueUrl('acme/widget', -5)).toThrow()
    expect(() => buildIssueUrl('acme/widget', 1.5)).toThrow()
    expect(() => buildIssueUrl('acme/widget', Number.NaN)).toThrow()
    expect(() => buildIssueUrl('acme/widget', 42, 'http://github.com')).toThrow()
    const basicAuthBaseUrl = ['https://', 'user', ':', 'pass', '@github.com'].join('')
    expect(() => buildIssueUrl('acme/widget', 42, basicAuthBaseUrl)).toThrow()
  })
})

describe('formatNotification', () => {
  it('formats all 4 notification kinds with expected titles and default bodies', () => {
    const planReady = formatNotification({
      kind: 'plan-ready',
      repo: 'acme/widget',
      issue: 12,
      dedupeKey: 'plan-12',
      timestamp: '2026-04-01T10:00:00.000Z',
    })
    expect(planReady).toEqual({
      kind: 'plan-ready',
      repo: 'acme/widget',
      issue: 12,
      url: 'https://github.com/acme/widget/issues/12',
      title: 'Plan ready: acme/widget#12',
      body: 'A plan is ready and awaiting your approval. Click to open the issue.',
      dedupeKey: 'plan-12',
      timestamp: '2026-04-01T10:00:00.000Z',
    })

    const runBlocked = formatNotification({
      kind: 'run-blocked',
      repo: 'acme/widget',
      issue: 13,
      detail: '   ',
      dedupeKey: 'blocked-13',
      timestamp: '2026-04-01T10:01:00.000Z',
    })
    expect(runBlocked.title).toBe('Run blocked: acme/widget#13')
    expect(runBlocked.body).toBe(
      'The Dark Factory run is blocked and needs attention. Click to open the issue.',
    )

    const question = formatNotification({
      kind: 'question',
      repo: 'acme/widget',
      issue: 14,
      dedupeKey: 'question-14',
      timestamp: '2026-04-01T10:02:00.000Z',
    })
    expect(question.title).toBe('Question on acme/widget#14')
    expect(question.body).toBe('Eve posted a question on this issue. Click to answer in GitHub.')

    const done = formatNotification({
      kind: 'done',
      repo: 'acme/widget',
      issue: 15,
      dedupeKey: 'done-15',
      timestamp: '2026-04-01T10:03:00.000Z',
    })
    expect(done.title).toBe('Run complete: acme/widget#15')
    expect(done.body).toBe('The Dark Factory run finished. Click to view the issue.')
  })

  it('collapses whitespace, truncates long detail to 200 chars, and redacts secrets', () => {
    const dynamicToken = ['ghp', 'secret1234567890'].join('_')
    const customSecret = 'my-private-webhook-value'

    const redacted = formatNotification({
      kind: 'run-blocked',
      repo: '  acme/widget  ',
      issue: 99,
      detail: `  Error with   token ${dynamicToken}\n\tand ${customSecret}  `,
      dedupeKey: '  key-99  ',
      secrets: [customSecret],
    })

    expect(redacted.repo).toBe('acme/widget')
    expect(redacted.dedupeKey).toBe('key-99')
    expect(redacted.body).toBe(`Error with token ${REDACTED} and ${REDACTED}`)
    expect(redacted.body).not.toContain(dynamicToken)
    expect(redacted.body).not.toContain(customSecret)
    expect(Number.isNaN(Date.parse(redacted.timestamp))).toBe(false)

    const longDetail = 'a'.repeat(250)
    const truncated = formatNotification({
      kind: 'done',
      repo: 'acme/widget',
      issue: 100,
      detail: longDetail,
      dedupeKey: 'key-100',
    })
    expect(truncated.body.length).toBe(200)
    expect(truncated.body.endsWith('…')).toBe(true)
    expect(truncated.body).toBe(`${'a'.repeat(199)}…`)

    const exactDetail = 'b'.repeat(200)
    const exact = formatNotification({
      kind: 'done',
      repo: 'acme/widget',
      issue: 101,
      detail: exactDetail,
      dedupeKey: 'key-101',
    })
    expect(exact.body).toBe(exactDetail)
  })

  it('throws when dedupeKey is empty or whitespace-only', () => {
    expect(() =>
      formatNotification({
        kind: 'done',
        repo: 'acme/widget',
        issue: 1,
        dedupeKey: '   ',
      }),
    ).toThrow()
  })
})

describe('classifyRunOutcome', () => {
  it('classifies failed runs (!ok) as run-blocked with exitCode and signal', () => {
    const nonZero = classifyRunOutcome(
      makeCompletedResult({ ok: false, exitCode: 2, signal: null }),
    )
    expect(nonZero).toEqual({
      kind: 'run-blocked',
      detail: 'Factory run failed (exitCode=2, signal=null)',
    })

    const signaled = classifyRunOutcome(
      makeCompletedResult({ ok: false, exitCode: null, signal: 'SIGTERM' }),
    )
    expect(signaled).toEqual({
      kind: 'run-blocked',
      detail: 'Factory run failed (exitCode=null, signal=SIGTERM)',
    })
  })

  it('classifies plan-ready markers from log output', () => {
    expect(
      classifyRunOutcome(makeCompletedResult(), 'Output:\n<!-- dark-factory:plan -->\nDone.'),
    ).toEqual({
      kind: 'plan-ready',
      detail: 'Plan posted and awaiting approval.',
    })

    expect(
      classifyRunOutcome(makeCompletedResult(), 'Status: Plan awaiting approval on issue #42'),
    ).toEqual({
      kind: 'plan-ready',
      detail: 'Plan posted and awaiting approval.',
    })
  })

  it('classifies question and needs-answer markers from log output', () => {
    expect(classifyRunOutcome(makeCompletedResult(), 'Label applied: needs-answer')).toEqual({
      kind: 'question',
      detail: 'Run parked with a question awaiting your reply.',
    })

    expect(
      classifyRunOutcome(makeCompletedResult(), 'Agent is awaiting human reply before continuing.'),
    ).toEqual({
      kind: 'question',
      detail: 'Run parked with a question awaiting your reply.',
    })

    expect(
      classifyRunOutcome(makeCompletedResult(), 'Session parked with a question for maintainer.'),
    ).toEqual({
      kind: 'question',
      detail: 'Run parked with a question awaiting your reply.',
    })
  })

  it('classifies blocked markers from log output', () => {
    expect(classifyRunOutcome(makeCompletedResult(), 'Notice: run blocked on CI.')).toEqual({
      kind: 'run-blocked',
      detail: 'Run reported blocked status.',
    })

    expect(classifyRunOutcome(makeCompletedResult(), 'status: blocked')).toEqual({
      kind: 'run-blocked',
      detail: 'Run reported blocked status.',
    })

    expect(
      classifyRunOutcome(makeCompletedResult(), 'Cannot proceed: claim held by worker'),
    ).toEqual({
      kind: 'run-blocked',
      detail: 'Run reported blocked status.',
    })
  })

  it('classifies clean successful runs as done', () => {
    expect(classifyRunOutcome(makeCompletedResult({ mode: 'start' }), 'All tests passed.')).toEqual(
      {
        kind: 'done',
        detail: 'Factory start run finished cleanly.',
      },
    )

    expect(classifyRunOutcome(makeCompletedResult({ mode: 'resume' }))).toEqual({
      kind: 'done',
      detail: 'Factory resume run finished cleanly.',
    })
  })
})

describe('createNotificationDispatcher', () => {
  it('validates maxSeenKeys option', () => {
    const baseOptions = {
      showNotification: vi.fn(),
      openExternal: vi.fn(),
    }

    expect(() => createNotificationDispatcher({ ...baseOptions, maxSeenKeys: 0 })).toThrow()
    expect(() => createNotificationDispatcher({ ...baseOptions, maxSeenKeys: -1 })).toThrow()
    expect(() => createNotificationDispatcher({ ...baseOptions, maxSeenKeys: 1.5 })).toThrow()
    expect(() =>
      createNotificationDispatcher({ ...baseOptions, maxSeenKeys: Number.POSITIVE_INFINITY }),
    ).toThrow()
  })

  it('deduplicates notifications and evicts oldest keys in FIFO order', () => {
    const showNotification = vi.fn()
    const openExternal = vi.fn()
    const dispatcher = createNotificationDispatcher({
      showNotification,
      openExternal,
      maxSeenKeys: 2,
    })

    const n1 = formatNotification({ kind: 'done', repo: 'acme/widget', issue: 1, dedupeKey: 'k1' })
    const n2 = formatNotification({ kind: 'done', repo: 'acme/widget', issue: 2, dedupeKey: 'k2' })
    const n3 = formatNotification({ kind: 'done', repo: 'acme/widget', issue: 3, dedupeKey: 'k3' })

    expect(dispatcher.notify(n1)).toBe(true)
    expect(dispatcher.notify(n1)).toBe(false)
    expect(dispatcher.hasNotified('k1')).toBe(true)
    expect(dispatcher.hasNotified('  k1  ')).toBe(true)

    expect(dispatcher.notify(n2)).toBe(true)
    expect(dispatcher.notify(n3)).toBe(true)

    expect(dispatcher.hasNotified('k1')).toBe(false)
    expect(dispatcher.hasNotified('k2')).toBe(true)
    expect(dispatcher.hasNotified('k3')).toBe(true)
    expect(dispatcher.notify(n1)).toBe(true)
    expect(showNotification).toHaveBeenCalledTimes(4)
  })

  it('tracks recent notifications newest-first, capped at MAX_RECENT_NOTIFICATIONS, with defensive clones', () => {
    const dispatcher = createNotificationDispatcher({
      showNotification: vi.fn(),
      openExternal: vi.fn(),
    })

    for (let i = 1; i <= MAX_RECENT_NOTIFICATIONS + 5; i += 1) {
      dispatcher.notify(
        formatNotification({
          kind: 'done',
          repo: 'acme/widget',
          issue: i,
          dedupeKey: `recent-${i}`,
        }),
      )
    }

    const recent = dispatcher.getRecent()
    expect(recent).toHaveLength(MAX_RECENT_NOTIFICATIONS)
    expect(recent[0]?.issue).toBe(MAX_RECENT_NOTIFICATIONS + 5)
    expect(recent[recent.length - 1]?.issue).toBe(6)

    recent[0].title = 'mutated'
    recent.pop()

    const recentAgain = dispatcher.getRecent()
    expect(recentAgain).toHaveLength(MAX_RECENT_NOTIFICATIONS)
    expect(recentAgain[0]?.title).toBe(`Run complete: acme/widget#${MAX_RECENT_NOTIFICATIONS + 5}`)
  })

  it('opens safe URLs on click and blocks unsafe URLs with an error log', async () => {
    const errors: string[] = []
    const logger = createSafeLogger({ writeError: (line) => errors.push(line) })
    const openExternal = vi.fn().mockResolvedValue(undefined)
    const callbacks: Array<() => void> = []

    const dispatcher = createNotificationDispatcher({
      showNotification: (_notification, onClick) => {
        callbacks.push(onClick)
      },
      openExternal,
      logger,
    })

    const safeNotification = formatNotification({
      kind: 'plan-ready',
      repo: 'acme/widget',
      issue: 42,
      dedupeKey: 'safe-42',
    })
    dispatcher.notify(safeNotification)
    callbacks[0]?.()

    await vi.waitFor(() => {
      expect(openExternal).toHaveBeenCalledWith('https://github.com/acme/widget/issues/42')
    })

    const unsafeNotification: FactoryNotification = {
      ...safeNotification,
      dedupeKey: 'unsafe-42',
      url: 'javascript:alert(1)',
    }
    dispatcher.notify(unsafeNotification)
    callbacks[1]?.()

    expect(openExternal).toHaveBeenCalledTimes(1)
    expect(errors.length).toBe(1)
    expect(errors[0]).toContain('unsafe')
  })

  it('isolates synchronous showNotification errors and sync/async openExternal errors', async () => {
    const errors: string[] = []
    const logger = createSafeLogger({ writeError: (line) => errors.push(line) })

    const throwingShowDispatcher = createNotificationDispatcher({
      showNotification: () => {
        throw new Error('tray unavailable')
      },
      openExternal: vi.fn(),
      logger,
    })

    const n1 = formatNotification({ kind: 'done', repo: 'acme/widget', issue: 1, dedupeKey: 'e1' })
    expect(() => throwingShowDispatcher.notify(n1)).not.toThrow()
    expect(errors.some((line) => line.includes('tray unavailable'))).toBe(true)

    const callbacks: Array<() => void> = []
    let callCount = 0
    const failingOpenDispatcher = createNotificationDispatcher({
      showNotification: (_notification, onClick) => {
        callbacks.push(onClick)
      },
      openExternal: () => {
        callCount += 1
        if (callCount === 1) {
          throw new Error('sync open failure')
        }
        return Promise.reject(new Error('async open failure'))
      },
      logger,
    })

    failingOpenDispatcher.notify(
      formatNotification({ kind: 'done', repo: 'acme/widget', issue: 2, dedupeKey: 'e2' }),
    )
    failingOpenDispatcher.notify(
      formatNotification({ kind: 'done', repo: 'acme/widget', issue: 3, dedupeKey: 'e3' }),
    )

    expect(() => callbacks[0]?.()).not.toThrow()
    expect(() => callbacks[1]?.()).not.toThrow()

    await vi.waitFor(() => {
      expect(errors.some((line) => line.includes('sync open failure'))).toBe(true)
      expect(errors.some((line) => line.includes('async open failure'))).toBe(true)
    })
  })
})

describe('resolveLogsDir', () => {
  it('prioritizes explicit logsDir over DFD_LOGS_DIR and OS defaults', () => {
    const resolved = resolveLogsDir({
      logsDir: '  ./custom/logs  ',
      env: { DFD_LOGS_DIR: '/env/logs', APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' },
      platform: 'win32',
      homedir: 'C:\\Users\\dev',
    })
    expect(resolved).toBe(path.resolve('./custom/logs'))
  })

  it('uses DFD_LOGS_DIR when explicit logsDir is omitted or blank', () => {
    const resolved = resolveLogsDir({
      logsDir: '   ',
      env: { DFD_LOGS_DIR: '  ./env-logs  ' },
      platform: 'linux',
      homedir: '/home/dev',
    })
    expect(resolved).toBe(path.resolve('./env-logs'))
  })

  it('resolves Windows app-data logs path with APPDATA and fallback', () => {
    const withAppData = resolveLogsDir({
      env: { APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' },
      platform: 'win32',
      homedir: 'C:\\Users\\dev',
    })
    expect(withAppData).toBe('C:\\Users\\dev\\AppData\\Roaming\\dark-factory-desktop\\logs')

    const withoutAppData = resolveLogsDir({
      env: {},
      platform: 'win32',
      homedir: 'C:\\Users\\dev',
    })
    expect(withoutAppData).toBe('C:\\Users\\dev\\AppData\\Roaming\\dark-factory-desktop\\logs')
  })

  it('resolves macOS Application Support logs path', () => {
    const resolved = resolveLogsDir({
      env: {},
      platform: 'darwin',
      homedir: '/Users/dev',
    })
    expect(resolved).toBe('/Users/dev/Library/Application Support/dark-factory-desktop/logs')
  })

  it('resolves Linux logs path with XDG_DATA_HOME and fallback', () => {
    const withXdg = resolveLogsDir({
      env: { XDG_DATA_HOME: '/custom/share' },
      platform: 'linux',
      homedir: '/home/dev',
    })
    expect(withXdg).toBe('/custom/share/dark-factory-desktop/logs')

    const withoutXdg = resolveLogsDir({
      env: {},
      platform: 'linux',
      homedir: '/home/dev',
    })
    expect(withoutXdg).toBe('/home/dev/.local/share/dark-factory-desktop/logs')
  })
})
