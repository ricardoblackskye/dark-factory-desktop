export interface LoginItemQueryOptions {
  platform: NodeJS.Platform
  isPackaged: boolean
  execPath: string
  appPath: string
}

export type LoginItemSettingsOptions = LoginItemQueryOptions & {
  openAtLogin: boolean
}

export type TrayWatcherState =
  'not-configured' | 'idle' | 'running' | 'paused' | 'backing-off' | 'rate-limited' | 'stopped'

export interface WatcherStatusSummary {
  state: TrayWatcherState
  lastPollAt: string | null
  lastError: string | null
  consecutiveErrors?: number
  rateLimit: {
    limited: boolean
    retryAfterMs: number | null
    resetAt: string | null
  }
}

export type TrayMenuItemDescriptor =
  | { type: 'normal'; label: string; enabled: false }
  | { type: 'separator' }
  | { type: 'checkbox'; id: 'open-at-login'; label: string; checked: boolean; enabled: boolean }
  | { type: 'normal'; id: 'toggle-pause'; label: string; enabled: boolean }
  | { type: 'normal'; id: 'settings' | 'quit'; label: string }

const HTML_ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
} as const

type HtmlEscapeChar = keyof typeof HTML_ESCAPE_MAP

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPE_MAP[char as HtmlEscapeChar])
}

export function isLoginItemSupported(platform: NodeJS.Platform): boolean {
  return platform === 'win32' || platform === 'darwin'
}

export function buildLoginItemQuery(options: LoginItemQueryOptions): {
  path?: string
  args?: string[]
} {
  if (options.platform === 'win32' && !options.isPackaged) {
    return {
      path: options.execPath,
      args: [options.appPath],
    }
  }

  return {}
}

export function buildLoginItemSettings(options: LoginItemSettingsOptions): {
  openAtLogin: boolean
  path?: string
  args?: string[]
} {
  return {
    openAtLogin: options.openAtLogin,
    ...buildLoginItemQuery(options),
  }
}

export function formatWatcherStateLabel(status: WatcherStatusSummary): string {
  switch (status.state) {
    case 'not-configured':
      return 'Not configured'
    case 'idle':
      return 'Idle'
    case 'running':
      return 'Running'
    case 'paused':
      return 'Paused'
    case 'backing-off':
      return status.consecutiveErrors && status.consecutiveErrors > 0
        ? `Backing off (retry #${status.consecutiveErrors})`
        : 'Backing off'
    case 'rate-limited':
      return 'Rate limited'
    case 'stopped':
      return 'Stopped'
  }
}

function formatRateLimitText(rateLimit: WatcherStatusSummary['rateLimit']): string {
  if (!rateLimit.limited) {
    return 'OK'
  }
  return rateLimit.resetAt && rateLimit.resetAt.length > 0
    ? `Limited until ${rateLimit.resetAt}`
    : 'Limited'
}

export function formatWatcherStatusLines(status: WatcherStatusSummary): string[] {
  const lines: string[] = [
    `Status: ${formatWatcherStateLabel(status)}`,
    `Last poll: ${status.lastPollAt ?? 'Never'}`,
  ]

  if (status.rateLimit.limited) {
    lines.push(`Rate limit: ${formatRateLimitText(status.rateLimit)}`)
  }

  const trimmedError = status.lastError?.trim()
  if (trimmedError && trimmedError.length > 0) {
    const collapsed = trimmedError.replace(/\s+/g, ' ')
    const normalized = collapsed.length > 100 ? `${collapsed.slice(0, 99)}…` : collapsed
    lines.push(`Last error: ${normalized}`)
  }

  return lines
}

export function formatTrayTooltip(appLabel: string, watcherStatus?: WatcherStatusSummary): string {
  if (watcherStatus === undefined) {
    return appLabel
  }
  return `${appLabel} — ${formatWatcherStateLabel(watcherStatus)}`
}

export function buildTrayMenuDescriptors(options: {
  appLabel: string
  openAtLogin: boolean
  loginItemSupported: boolean
  watcherStatus?: WatcherStatusSummary
}): TrayMenuItemDescriptor[] {
  const baseTail: TrayMenuItemDescriptor[] = [
    {
      type: 'checkbox',
      id: 'open-at-login',
      label: 'Start at login',
      checked: options.loginItemSupported && options.openAtLogin,
      enabled: options.loginItemSupported,
    },
    { type: 'normal', id: 'settings', label: 'Settings…' },
    { type: 'separator' },
    { type: 'normal', id: 'quit', label: 'Quit' },
  ]

  if (options.watcherStatus === undefined) {
    return [
      { type: 'normal', label: options.appLabel, enabled: false },
      { type: 'separator' },
      ...baseTail,
    ]
  }

  const statusLines: TrayMenuItemDescriptor[] = formatWatcherStatusLines(options.watcherStatus).map(
    (line) => ({
      type: 'normal',
      label: line,
      enabled: false,
    }),
  )
  const isPaused = options.watcherStatus.state === 'paused'
  const canToggle =
    options.watcherStatus.state === 'running' ||
    options.watcherStatus.state === 'paused' ||
    options.watcherStatus.state === 'backing-off' ||
    options.watcherStatus.state === 'rate-limited'

  return [
    { type: 'normal', label: options.appLabel, enabled: false },
    ...statusLines,
    { type: 'separator' },
    {
      type: 'normal',
      id: 'toggle-pause',
      label: isPaused ? 'Resume watching' : 'Pause watching',
      enabled: canToggle,
    },
    { type: 'separator' },
    ...baseTail,
  ]
}

export function renderSettingsHtml(options: {
  appLabel: string
  version: string
  openAtLogin: boolean
  loginItemSupported: boolean
  watcherStatus?: WatcherStatusSummary
}): string {
  const escapedLabel = escapeHtml(options.appLabel)
  const escapedVersion = escapeHtml(options.version)
  const loginStatus = !options.loginItemSupported
    ? 'Unsupported on Linux'
    : options.openAtLogin
      ? 'Enabled'
      : 'Disabled'

  const watcherRows =
    options.watcherStatus === undefined
      ? ''
      : `
      <dt>Watcher status</dt>
      <dd>${escapeHtml(formatWatcherStateLabel(options.watcherStatus))}</dd>
      <dt>Last poll</dt>
      <dd>${escapeHtml(options.watcherStatus.lastPollAt ?? 'Never')}</dd>
      <dt>Rate limit</dt>
      <dd>${escapeHtml(formatRateLimitText(options.watcherStatus.rateLimit))}</dd>
      <dt>Last error</dt>
      <dd>${escapeHtml(options.watcherStatus.lastError?.trim() || 'None')}</dd>`

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapedLabel}</title>
    <style>
      :root {
        color-scheme: light dark;
        font-family: system-ui, sans-serif;
      }
      body {
        margin: 0;
        padding: 24px;
        line-height: 1.5;
      }
      h1 {
        margin: 0 0 16px;
        font-size: 1.25rem;
      }
      dl {
        margin: 0;
        display: grid;
        grid-template-columns: auto 1fr;
        gap: 8px 16px;
      }
      dt {
        font-weight: 600;
      }
      dd {
        margin: 0;
      }
    </style>
  </head>
  <body>
    <h1>${escapedLabel}</h1>
    <dl>
      <dt>Version</dt>
      <dd>${escapedVersion}</dd>
      <dt>Start at login</dt>
      <dd>${loginStatus}</dd>${watcherRows}
    </dl>
  </body>
</html>`
}

export function parseSmokeFlags(argv: readonly string[]): { smoke: boolean } {
  return { smoke: argv.includes('--smoke') }
}
