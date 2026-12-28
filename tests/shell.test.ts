import { describe, expect, it } from 'vitest'
import {
  buildLoginItemQuery,
  buildLoginItemSettings,
  buildTrayMenuDescriptors,
  escapeHtml,
  formatTrayTooltip,
  formatWatchedReposLine,
  formatWatcherStateLabel,
  formatWatcherStatusLines,
  isLoginItemSupported,
  parseAppFlags,
  parseSmokeFlags,
  renderSettingsHtml,
  validateRunNowInput,
  type WatcherStatusSummary,
} from '../src/shell.js'

describe('escapeHtml', () => {
  it('escapes all HTML special characters', () => {
    expect(escapeHtml(`<script>alert("x" & 'y')</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;',
    )
  })

  it('returns plain strings unchanged', () => {
    expect(escapeHtml('Dark Factory Desktop 0.1.0')).toBe('Dark Factory Desktop 0.1.0')
  })
})

describe('isLoginItemSupported', () => {
  it('returns true on Windows and macOS', () => {
    expect(isLoginItemSupported('win32')).toBe(true)
    expect(isLoginItemSupported('darwin')).toBe(true)
  })

  it('returns false on Linux and other platforms', () => {
    expect(isLoginItemSupported('linux')).toBe(false)
    expect(isLoginItemSupported('freebsd')).toBe(false)
  })
})

describe('buildLoginItemQuery and buildLoginItemSettings', () => {
  const baseOptions = {
    execPath: 'C:\\Program Files\\Electron\\electron.exe',
    appPath: 'C:\\Dev\\dark-factory-desktop',
  }

  it('includes path and args on unpackaged Windows', () => {
    const query = buildLoginItemQuery({
      ...baseOptions,
      platform: 'win32',
      isPackaged: false,
    })

    expect(query).toEqual({
      path: baseOptions.execPath,
      args: [baseOptions.appPath],
    })

    expect(
      buildLoginItemSettings({
        ...baseOptions,
        platform: 'win32',
        isPackaged: false,
        openAtLogin: true,
      }),
    ).toEqual({
      openAtLogin: true,
      path: baseOptions.execPath,
      args: [baseOptions.appPath],
    })

    expect(
      buildLoginItemSettings({
        ...baseOptions,
        platform: 'win32',
        isPackaged: false,
        openAtLogin: false,
      }),
    ).toEqual({
      openAtLogin: false,
      path: baseOptions.execPath,
      args: [baseOptions.appPath],
    })
  })

  it('omits path and args on packaged Windows', () => {
    const query = buildLoginItemQuery({
      ...baseOptions,
      platform: 'win32',
      isPackaged: true,
    })

    expect(query).toEqual({})

    expect(
      buildLoginItemSettings({
        ...baseOptions,
        platform: 'win32',
        isPackaged: true,
        openAtLogin: true,
      }),
    ).toEqual({ openAtLogin: true })
  })

  it('omits path and args on unpackaged macOS', () => {
    const query = buildLoginItemQuery({
      ...baseOptions,
      platform: 'darwin',
      isPackaged: false,
    })

    expect(query).toEqual({})

    expect(
      buildLoginItemSettings({
        ...baseOptions,
        platform: 'darwin',
        isPackaged: false,
        openAtLogin: false,
      }),
    ).toEqual({ openAtLogin: false })
  })
})

describe('buildTrayMenuDescriptors', () => {
  it('builds descriptors in exact order when login item is supported and enabled', () => {
    const descriptors = buildTrayMenuDescriptors({
      appLabel: 'Dark Factory Desktop',
      openAtLogin: true,
      loginItemSupported: true,
    })

    expect(descriptors).toEqual([
      { type: 'normal', label: 'Dark Factory Desktop', enabled: false },
      { type: 'separator' },
      {
        type: 'checkbox',
        id: 'open-at-login',
        label: 'Start at login',
        checked: true,
        enabled: true,
      },
      { type: 'normal', id: 'settings', label: 'Settings…' },
      { type: 'separator' },
      { type: 'normal', id: 'quit', label: 'Quit' },
    ])
  })

  it('marks checkbox unchecked when login item is supported and disabled', () => {
    const descriptors = buildTrayMenuDescriptors({
      appLabel: 'Dark Factory Desktop',
      openAtLogin: false,
      loginItemSupported: true,
    })

    expect(descriptors[2]).toEqual({
      type: 'checkbox',
      id: 'open-at-login',
      label: 'Start at login',
      checked: false,
      enabled: true,
    })
  })

  it('forces checkbox unchecked and disabled when login item is unsupported', () => {
    const descriptors = buildTrayMenuDescriptors({
      appLabel: 'Dark Factory Desktop',
      openAtLogin: true,
      loginItemSupported: false,
    })

    expect(descriptors[2]).toEqual({
      type: 'checkbox',
      id: 'open-at-login',
      label: 'Start at login',
      checked: false,
      enabled: false,
    })
  })
})

describe('renderSettingsHtml', () => {
  it('renders an HTML5 document with escaped label and version and Enabled status', () => {
    const html = renderSettingsHtml({
      appLabel: 'Dark <Factory> & "Desktop"',
      version: `0.1.0-'beta'`,
      openAtLogin: true,
      loginItemSupported: true,
    })

    expect(html.toLowerCase().startsWith('<!doctype html>')).toBe(true)
    expect(html).toContain('<title>Dark &lt;Factory&gt; &amp; &quot;Desktop&quot;</title>')
    expect(html).toContain('Dark &lt;Factory&gt; &amp; &quot;Desktop&quot;')
    expect(html).toContain('0.1.0-&#39;beta&#39;')
    expect(html).not.toContain('<Factory>')
    expect(html).toContain('Enabled')
  })

  it('renders Disabled when login item is supported and disabled', () => {
    const html = renderSettingsHtml({
      appLabel: 'Dark Factory Desktop',
      version: '0.1.0',
      openAtLogin: false,
      loginItemSupported: true,
    })

    expect(html).toContain('Disabled')
  })

  it('renders Unsupported on Linux when login item is not supported', () => {
    const html = renderSettingsHtml({
      appLabel: 'Dark Factory Desktop',
      version: '0.1.0',
      openAtLogin: true,
      loginItemSupported: false,
    })

    expect(html).toContain('Unsupported on Linux')
  })
})

describe('parseSmokeFlags', () => {
  it('detects --smoke when present', () => {
    expect(parseSmokeFlags(['electron', '.', '--smoke'])).toEqual({ smoke: true })
  })

  it('returns false when --smoke is absent', () => {
    expect(parseSmokeFlags(['electron', '.'])).toEqual({ smoke: false })
  })

  it('returns false for empty argv', () => {
    expect(parseSmokeFlags([])).toEqual({ smoke: false })
  })
})

function makeWatcherStatus(overrides: Partial<WatcherStatusSummary> = {}): WatcherStatusSummary {
  return {
    state: 'running',
    lastPollAt: '2026-12-28T17:00:00.000Z',
    lastError: null,
    consecutiveErrors: 0,
    rateLimit: {
      limited: false,
      retryAfterMs: null,
      resetAt: null,
    },
    ...overrides,
  }
}

describe('formatWatcherStateLabel', () => {
  it('formats every watcher state label', () => {
    expect(formatWatcherStateLabel(makeWatcherStatus({ state: 'not-configured' }))).toBe(
      'Not configured',
    )
    expect(formatWatcherStateLabel(makeWatcherStatus({ state: 'idle' }))).toBe('Idle')
    expect(formatWatcherStateLabel(makeWatcherStatus({ state: 'running' }))).toBe('Running')
    expect(formatWatcherStateLabel(makeWatcherStatus({ state: 'paused' }))).toBe('Paused')
    expect(
      formatWatcherStateLabel(makeWatcherStatus({ state: 'backing-off', consecutiveErrors: 0 })),
    ).toBe('Backing off')
    expect(
      formatWatcherStateLabel(
        makeWatcherStatus({ state: 'backing-off', consecutiveErrors: undefined }),
      ),
    ).toBe('Backing off')
    expect(
      formatWatcherStateLabel(makeWatcherStatus({ state: 'backing-off', consecutiveErrors: 3 })),
    ).toBe('Backing off (retry #3)')
    expect(formatWatcherStateLabel(makeWatcherStatus({ state: 'rate-limited' }))).toBe(
      'Rate limited',
    )
    expect(formatWatcherStateLabel(makeWatcherStatus({ state: 'stopped' }))).toBe('Stopped')
  })
})

describe('formatWatcherStatusLines', () => {
  it('always includes status and last poll lines', () => {
    expect(
      formatWatcherStatusLines(makeWatcherStatus({ state: 'idle', lastPollAt: null })),
    ).toEqual(['Status: Idle', 'Last poll: Never'])
  })

  it('includes rate limit line with resetAt when limited', () => {
    expect(
      formatWatcherStatusLines(
        makeWatcherStatus({
          state: 'rate-limited',
          rateLimit: {
            limited: true,
            retryAfterMs: 60_000,
            resetAt: '2026-12-28T17:01:00.000Z',
          },
        }),
      ),
    ).toEqual([
      'Status: Rate limited',
      'Last poll: 2026-12-28T17:00:00.000Z',
      'Rate limit: Limited until 2026-12-28T17:01:00.000Z',
    ])
  })

  it('falls back to generic rate limit line when resetAt is empty or null', () => {
    expect(
      formatWatcherStatusLines(
        makeWatcherStatus({
          state: 'rate-limited',
          rateLimit: {
            limited: true,
            retryAfterMs: 60_000,
            resetAt: null,
          },
        }),
      ),
    ).toContain('Rate limit: Limited')

    expect(
      formatWatcherStatusLines(
        makeWatcherStatus({
          state: 'rate-limited',
          rateLimit: {
            limited: true,
            retryAfterMs: 60_000,
            resetAt: '',
          },
        }),
      ),
    ).toContain('Rate limit: Limited')
  })

  it('normalizes multiline errors and omits whitespace-only errors', () => {
    expect(
      formatWatcherStatusLines(
        makeWatcherStatus({
          state: 'backing-off',
          consecutiveErrors: 2,
          lastError: '  Line one\n\tLine   two\r\nLine three  ',
        }),
      ),
    ).toEqual([
      'Status: Backing off (retry #2)',
      'Last poll: 2026-12-28T17:00:00.000Z',
      'Last error: Line one Line two Line three',
    ])

    expect(
      formatWatcherStatusLines(
        makeWatcherStatus({
          lastError: '   \n\t  ',
        }),
      ),
    ).toEqual(['Status: Running', 'Last poll: 2026-12-28T17:00:00.000Z'])
  })

  it('truncates normalized errors longer than 100 characters with an ellipsis', () => {
    const exact100 = 'a'.repeat(100)
    const lines100 = formatWatcherStatusLines(makeWatcherStatus({ lastError: exact100 }))
    expect(lines100).toContain(`Last error: ${exact100}`)

    const over100 = `${'b'.repeat(99)}cd`
    const linesOver = formatWatcherStatusLines(makeWatcherStatus({ lastError: over100 }))
    expect(linesOver).toContain(`Last error: ${'b'.repeat(99)}…`)
  })
})

describe('formatTrayTooltip', () => {
  it('returns appLabel unchanged when watcherStatus is omitted', () => {
    expect(formatTrayTooltip('Dark Factory Desktop')).toBe('Dark Factory Desktop')
  })

  it('appends the formatted watcher state label when watcherStatus is provided', () => {
    expect(
      formatTrayTooltip(
        'Dark Factory Desktop',
        makeWatcherStatus({ state: 'backing-off', consecutiveErrors: 2 }),
      ),
    ).toBe('Dark Factory Desktop — Backing off (retry #2)')
  })
})

describe('buildTrayMenuDescriptors with watcherStatus', () => {
  it('includes status lines and enabled action items when running', () => {
    const descriptors = buildTrayMenuDescriptors({
      appLabel: 'Dark Factory Desktop',
      openAtLogin: true,
      loginItemSupported: true,
      watcherStatus: makeWatcherStatus({ state: 'running' }),
    })

    expect(descriptors).toEqual([
      { type: 'normal', label: 'Dark Factory Desktop', enabled: false },
      { type: 'normal', label: 'Status: Running', enabled: false },
      { type: 'normal', label: 'Last poll: 2026-12-28T17:00:00.000Z', enabled: false },
      { type: 'separator' },
      { type: 'normal', id: 'toggle-pause', label: 'Pause watching', enabled: true },
      { type: 'normal', id: 'run-now', label: 'Run now…', enabled: true },
      { type: 'normal', id: 'open-logs', label: 'Open logs', enabled: true },
      { type: 'normal', id: 'open-config', label: 'Open config', enabled: true },
      { type: 'separator' },
      {
        type: 'checkbox',
        id: 'open-at-login',
        label: 'Start at login',
        checked: true,
        enabled: true,
      },
      { type: 'normal', id: 'settings', label: 'Settings…' },
      { type: 'separator' },
      { type: 'normal', id: 'quit', label: 'Quit' },
    ])
  })

  it('shows enabled Resume watching item when paused', () => {
    const descriptors = buildTrayMenuDescriptors({
      appLabel: 'Dark Factory Desktop',
      openAtLogin: false,
      loginItemSupported: true,
      watcherStatus: makeWatcherStatus({ state: 'paused' }),
    })

    expect(descriptors).toContainEqual({
      type: 'normal',
      id: 'toggle-pause',
      label: 'Resume watching',
      enabled: true,
    })
  })

  it('keeps toggle-pause enabled when backing-off or rate-limited', () => {
    const backingOff = buildTrayMenuDescriptors({
      appLabel: 'Dark Factory Desktop',
      openAtLogin: false,
      loginItemSupported: true,
      watcherStatus: makeWatcherStatus({
        state: 'backing-off',
        consecutiveErrors: 1,
        lastError: 'Network error',
      }),
    })
    expect(backingOff).toContainEqual({
      type: 'normal',
      label: 'Status: Backing off (retry #1)',
      enabled: false,
    })
    expect(backingOff).toContainEqual({
      type: 'normal',
      label: 'Last error: Network error',
      enabled: false,
    })
    expect(backingOff).toContainEqual({
      type: 'normal',
      id: 'toggle-pause',
      label: 'Pause watching',
      enabled: true,
    })

    const rateLimited = buildTrayMenuDescriptors({
      appLabel: 'Dark Factory Desktop',
      openAtLogin: false,
      loginItemSupported: true,
      watcherStatus: makeWatcherStatus({
        state: 'rate-limited',
        rateLimit: {
          limited: true,
          retryAfterMs: 30_000,
          resetAt: '2026-12-28T17:00:30.000Z',
        },
      }),
    })
    expect(rateLimited).toContainEqual({
      type: 'normal',
      label: 'Rate limit: Limited until 2026-12-28T17:00:30.000Z',
      enabled: false,
    })
    expect(rateLimited).toContainEqual({
      type: 'normal',
      id: 'toggle-pause',
      label: 'Pause watching',
      enabled: true,
    })
  })

  it('disables toggle-pause when not-configured, idle, or stopped', () => {
    for (const state of ['not-configured', 'idle', 'stopped'] as const) {
      const descriptors = buildTrayMenuDescriptors({
        appLabel: 'Dark Factory Desktop',
        openAtLogin: false,
        loginItemSupported: true,
        watcherStatus: makeWatcherStatus({ state, lastPollAt: null }),
      })

      expect(descriptors).toContainEqual({
        type: 'normal',
        id: 'toggle-pause',
        label: 'Pause watching',
        enabled: false,
      })
    }
  })
})

describe('renderSettingsHtml with watcherStatus', () => {
  it('renders watcher status rows when watcherStatus is provided', () => {
    const html = renderSettingsHtml({
      appLabel: 'Dark Factory Desktop',
      version: '0.1.0',
      openAtLogin: true,
      loginItemSupported: true,
      watcherStatus: makeWatcherStatus({
        state: 'running',
        lastPollAt: null,
        lastError: null,
      }),
    })

    expect(html).toContain('<dt>Watcher status</dt>')
    expect(html).toContain('<dd>Running</dd>')
    expect(html).toContain('<dt>Last poll</dt>')
    expect(html).toContain('<dd>Never</dd>')
    expect(html).toContain('<dt>Rate limit</dt>')
    expect(html).toContain('<dd>OK</dd>')
    expect(html).toContain('<dt>Last error</dt>')
    expect(html).toContain('<dd>None</dd>')
  })

  it('escapes HTML injection payloads in lastError, lastPollAt, and rateLimit.resetAt', () => {
    const html = renderSettingsHtml({
      appLabel: 'Dark Factory Desktop',
      version: '0.1.0',
      openAtLogin: false,
      loginItemSupported: true,
      watcherStatus: makeWatcherStatus({
        state: 'rate-limited',
        lastPollAt: '<img src=x onerror="poll()">',
        lastError: `<script>alert('err' & "xss")</script>`,
        rateLimit: {
          limited: true,
          retryAfterMs: 1000,
          resetAt: '<b>2026</b>',
        },
      }),
    })

    expect(html).toContain('<dd>Rate limited</dd>')
    expect(html).toContain('<dd>&lt;img src=x onerror=&quot;poll()&quot;&gt;</dd>')
    expect(html).toContain('<dd>Limited until &lt;b&gt;2026&lt;/b&gt;</dd>')
    expect(html).toContain(
      '<dd>&lt;script&gt;alert(&#39;err&#39; &amp; &quot;xss&quot;)&lt;/script&gt;</dd>',
    )
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('<b>2026</b>')
  })

  it('renders generic Limited rate limit text when limited without resetAt', () => {
    const html = renderSettingsHtml({
      appLabel: 'Dark Factory Desktop',
      version: '0.1.0',
      openAtLogin: false,
      loginItemSupported: true,
      watcherStatus: makeWatcherStatus({
        state: 'rate-limited',
        rateLimit: {
          limited: true,
          retryAfterMs: 1000,
          resetAt: null,
        },
      }),
    })

    expect(html).toContain('<dd>Limited</dd>')
  })

  it('normalizes whitespace-only lastError to None', () => {
    const html = renderSettingsHtml({
      appLabel: 'Dark Factory Desktop',
      version: '0.1.0',
      openAtLogin: false,
      loginItemSupported: true,
      watcherStatus: makeWatcherStatus({
        lastError: '   \n\t  ',
      }),
    })

    expect(html).toContain('<dt>Last error</dt>')
    expect(html).toContain('<dd>None</dd>')
  })
})

describe('formatWatchedReposLine', () => {
  it('returns null when repos are omitted, empty, or whitespace-only', () => {
    expect(formatWatchedReposLine()).toBeNull()
    expect(formatWatchedReposLine([])).toBeNull()
    expect(formatWatchedReposLine(['', '   ', '\t'])).toBeNull()
  })

  it('joins up to three trimmed non-empty repos with commas', () => {
    expect(formatWatchedReposLine([' owner/a '])).toBe('owner/a')
    expect(formatWatchedReposLine(['owner/a', '  ', 'owner/b'])).toBe('owner/a, owner/b')
    expect(formatWatchedReposLine(['owner/a', 'owner/b', 'owner/c'])).toBe(
      'owner/a, owner/b, owner/c',
    )
  })

  it('truncates lists longer than three repos with (+N more)', () => {
    expect(formatWatchedReposLine(['owner/a', 'owner/b', 'owner/c', 'owner/d'])).toBe(
      'owner/a, owner/b (+2 more)',
    )
    expect(formatWatchedReposLine(['owner/a', 'owner/b', 'owner/c', 'owner/d', 'owner/e'])).toBe(
      'owner/a, owner/b (+3 more)',
    )
  })
})

describe('formatWatcherStatusLines with watchedRepos', () => {
  it('places Watched repos right after Last poll when repos are provided', () => {
    expect(
      formatWatcherStatusLines(
        makeWatcherStatus({
          state: 'rate-limited',
          watchedRepos: ['acme/alpha', 'acme/beta'],
          rateLimit: {
            limited: true,
            retryAfterMs: 30_000,
            resetAt: '2026-12-28T17:01:00.000Z',
          },
          lastError: 'Temporary failure',
        }),
      ),
    ).toEqual([
      'Status: Rate limited',
      'Last poll: 2026-12-28T17:00:00.000Z',
      'Watched repos: acme/alpha, acme/beta',
      'Rate limit: Limited until 2026-12-28T17:01:00.000Z',
      'Last error: Temporary failure',
    ])
  })

  it('omits Watched repos when watchedRepos is empty', () => {
    expect(formatWatcherStatusLines(makeWatcherStatus({ watchedRepos: [] }))).toEqual([
      'Status: Running',
      'Last poll: 2026-12-28T17:00:00.000Z',
    ])
  })
})

describe('buildTrayMenuDescriptors run-now / open-logs / open-config states', () => {
  it('enables run-now for idle, running, paused, backing-off, and rate-limited states', () => {
    for (const state of ['idle', 'running', 'paused', 'backing-off', 'rate-limited'] as const) {
      const descriptors = buildTrayMenuDescriptors({
        appLabel: 'Dark Factory Desktop',
        openAtLogin: false,
        loginItemSupported: true,
        watcherStatus: makeWatcherStatus({ state }),
      })

      expect(descriptors).toContainEqual({
        type: 'normal',
        id: 'run-now',
        label: 'Run now…',
        enabled: true,
      })
      expect(descriptors).toContainEqual({
        type: 'normal',
        id: 'open-logs',
        label: 'Open logs',
        enabled: true,
      })
      expect(descriptors).toContainEqual({
        type: 'normal',
        id: 'open-config',
        label: 'Open config',
        enabled: true,
      })
    }
  })

  it('disables run-now when not-configured or stopped while keeping open-logs and open-config enabled', () => {
    for (const state of ['not-configured', 'stopped'] as const) {
      const descriptors = buildTrayMenuDescriptors({
        appLabel: 'Dark Factory Desktop',
        openAtLogin: false,
        loginItemSupported: true,
        watcherStatus: makeWatcherStatus({ state, lastPollAt: null }),
      })

      expect(descriptors).toContainEqual({
        type: 'normal',
        id: 'run-now',
        label: 'Run now…',
        enabled: false,
      })
      expect(descriptors).toContainEqual({
        type: 'normal',
        id: 'open-logs',
        label: 'Open logs',
        enabled: true,
      })
      expect(descriptors).toContainEqual({
        type: 'normal',
        id: 'open-config',
        label: 'Open config',
        enabled: true,
      })
    }
  })
})

describe('validateRunNowInput', () => {
  it('accepts valid start input with numeric issue and defaults mode to start', () => {
    expect(validateRunNowInput({ repo: ' acme/widget ', issue: 42 })).toEqual({
      ok: true,
      request: {
        repo: 'acme/widget',
        issue: 42,
        mode: 'start',
      },
    })
  })

  it('accepts valid start input with digit-only string issue and ignores whitespace-only replyBody', () => {
    expect(
      validateRunNowInput({
        repo: 'acme/widget.js',
        issue: ' 105 ',
        mode: 'start',
        replyBody: '   ',
      }),
    ).toEqual({
      ok: true,
      request: {
        repo: 'acme/widget.js',
        issue: 105,
        mode: 'start',
      },
    })
  })

  it('accepts valid resume input with and without replyBody', () => {
    expect(
      validateRunNowInput({
        repo: 'acme/widget',
        issue: 7,
        mode: 'resume',
        replyBody: '  Use SQLite  ',
      }),
    ).toEqual({
      ok: true,
      request: {
        repo: 'acme/widget',
        issue: 7,
        mode: 'resume',
        replyBody: 'Use SQLite',
      },
    })

    expect(
      validateRunNowInput({
        repo: 'acme/widget',
        issue: '7',
        mode: 'resume',
        replyBody: '   ',
      }),
    ).toEqual({
      ok: true,
      request: {
        repo: 'acme/widget',
        issue: 7,
        mode: 'resume',
      },
    })
  })

  it('rejects invalid repository identifiers and path traversal segments', () => {
    for (const repo of [
      '',
      '   ',
      'only-owner',
      'a/b/c',
      '../repo',
      'owner/..',
      './repo',
      'owner/.',
      'owner/repo with space',
      123,
      null,
    ]) {
      const result = validateRunNowInput({ repo, issue: 1 })
      expect(result.ok).toBe(false)
    }
  })

  it('rejects invalid issue numbers', () => {
    for (const issue of [
      0,
      -5,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      '',
      '0',
      '-1',
      '12abc',
      '1e3',
      '9999999999999999999999999',
      null,
      undefined,
    ]) {
      const result = validateRunNowInput({ repo: 'acme/widget', issue })
      expect(result.ok).toBe(false)
    }
  })

  it('rejects invalid mode values', () => {
    for (const mode of ['restart', '', 123, null]) {
      const result = validateRunNowInput({ repo: 'acme/widget', issue: 1, mode })
      expect(result.ok).toBe(false)
    }
  })

  it('rejects non-empty replyBody on start runs', () => {
    expect(
      validateRunNowInput({
        repo: 'acme/widget',
        issue: 12,
        mode: 'start',
        replyBody: 'Answer text',
      }),
    ).toEqual({
      ok: false,
      error: 'Reply body is only valid for resume runs.',
    })
  })

  it('rejects non-string replyBody values', () => {
    const result = validateRunNowInput({
      repo: 'acme/widget',
      issue: 12,
      mode: 'resume',
      replyBody: 42,
    })
    expect(result.ok).toBe(false)
  })
})

describe('parseAppFlags', () => {
  it('returns default flags when argv has no matching flags', () => {
    expect(parseAppFlags([])).toEqual({
      smoke: false,
      uiTest: false,
      screenshotPath: null,
    })
    expect(parseAppFlags(['electron', '.'])).toEqual({
      smoke: false,
      uiTest: false,
      screenshotPath: null,
    })
  })

  it('parses --smoke, --ui-test, and --screenshot=<path>', () => {
    expect(
      parseAppFlags(['electron', '.', '--smoke', '--ui-test', '--screenshot= docs/panel.png ']),
    ).toEqual({
      smoke: true,
      uiTest: true,
      screenshotPath: 'docs/panel.png',
    })
  })

  it('parses --screenshot <path> as separate arguments', () => {
    expect(
      parseAppFlags(['electron', '.', '--ui-test', '--screenshot', ' docs/screenshots/panel.png ']),
    ).toEqual({
      smoke: false,
      uiTest: true,
      screenshotPath: 'docs/screenshots/panel.png',
    })
  })

  it('returns null screenshotPath when --screenshot value is missing, blank, or another flag', () => {
    expect(parseAppFlags(['--screenshot='])).toEqual({
      smoke: false,
      uiTest: false,
      screenshotPath: null,
    })
    expect(parseAppFlags(['--screenshot=   '])).toEqual({
      smoke: false,
      uiTest: false,
      screenshotPath: null,
    })
    expect(parseAppFlags(['--screenshot'])).toEqual({
      smoke: false,
      uiTest: false,
      screenshotPath: null,
    })
    expect(parseAppFlags(['--screenshot', '--ui-test'])).toEqual({
      smoke: false,
      uiTest: true,
      screenshotPath: null,
    })
  })
})
