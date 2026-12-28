import type { FactoryRunRequest } from './factory-runner.js'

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

export interface ControlPanelNotificationItem {
  kind: 'plan-ready' | 'run-blocked' | 'question' | 'done'
  repo: string
  issue: number
  title: string
  body: string
  url: string
  timestamp: string
}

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
  watchedRepos?: readonly string[]
  recentNotifications?: readonly ControlPanelNotificationItem[]
}

export type TrayMenuItemDescriptor =
  | { type: 'normal'; label: string; enabled: false }
  | { type: 'separator' }
  | { type: 'checkbox'; id: 'open-at-login'; label: string; checked: boolean; enabled: boolean }
  | { type: 'normal'; id: 'toggle-pause'; label: string; enabled: boolean }
  | { type: 'normal'; id: 'run-now' | 'open-logs' | 'open-config'; label: string; enabled: boolean }
  | { type: 'normal'; id: 'settings' | 'quit'; label: string }

export interface ControlPanelSnapshot {
  appLabel: string
  version: string
  openAtLogin: boolean
  loginItemSupported: boolean
  watcherStatus: WatcherStatusSummary
  configPath: string
  logsDir: string
}

export type RunNowValidationResult =
  { ok: true; request: FactoryRunRequest } | { ok: false; error: string }

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const DIGITS_PATTERN = /^\d+$/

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

export function formatWatchedReposLine(repos?: readonly string[]): string | null {
  if (!repos || repos.length === 0) {
    return null
  }

  const normalized = repos.map((repo) => repo.trim()).filter((repo) => repo.length > 0)
  if (normalized.length === 0) {
    return null
  }

  if (normalized.length <= 3) {
    return normalized.join(', ')
  }

  return `${normalized[0]}, ${normalized[1]} (+${normalized.length - 2} more)`
}

export function formatWatcherStatusLines(status: WatcherStatusSummary): string[] {
  const lines: string[] = [
    `Status: ${formatWatcherStateLabel(status)}`,
    `Last poll: ${status.lastPollAt ?? 'Never'}`,
  ]

  const watchedLine = formatWatchedReposLine(status.watchedRepos)
  if (watchedLine !== null) {
    lines.push(`Watched repos: ${watchedLine}`)
  }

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
  const canRunNow =
    options.watcherStatus.state !== 'not-configured' && options.watcherStatus.state !== 'stopped'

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
    {
      type: 'normal',
      id: 'run-now',
      label: 'Run now…',
      enabled: canRunNow,
    },
    {
      type: 'normal',
      id: 'open-logs',
      label: 'Open logs',
      enabled: true,
    },
    {
      type: 'normal',
      id: 'open-config',
      label: 'Open config',
      enabled: true,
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

export function validateRunNowInput(input: {
  repo: unknown
  issue: unknown
  mode?: unknown
  replyBody?: unknown
}): RunNowValidationResult {
  const trimmedRepo = typeof input.repo === 'string' ? input.repo.trim() : ''
  const [owner, repoName] = trimmedRepo.split('/')
  if (
    !REPO_PATTERN.test(trimmedRepo) ||
    owner === '.' ||
    owner === '..' ||
    repoName === '.' ||
    repoName === '..'
  ) {
    return { ok: false, error: 'Repository must be in "owner/repo" format.' }
  }

  let issueNumber: number | null = null
  if (typeof input.issue === 'number') {
    if (Number.isSafeInteger(input.issue) && input.issue > 0) {
      issueNumber = input.issue
    }
  } else if (typeof input.issue === 'string') {
    const trimmedIssue = input.issue.trim()
    if (DIGITS_PATTERN.test(trimmedIssue)) {
      const parsed = Number(trimmedIssue)
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        issueNumber = parsed
      }
    }
  }

  if (issueNumber === null) {
    return { ok: false, error: 'Issue number must be a positive integer.' }
  }

  const mode = input.mode === undefined ? 'start' : input.mode
  if (mode !== 'start' && mode !== 'resume') {
    return { ok: false, error: 'Run mode must be "start" or "resume".' }
  }

  let trimmedReply: string | undefined
  if (input.replyBody !== undefined) {
    if (typeof input.replyBody !== 'string') {
      return { ok: false, error: 'Reply body must be a string.' }
    }
    const candidate = input.replyBody.trim()
    if (candidate.length > 0) {
      if (mode === 'start') {
        return { ok: false, error: 'Reply body is only valid for resume runs.' }
      }
      trimmedReply = candidate
    }
  }

  return {
    ok: true,
    request: {
      repo: trimmedRepo,
      issue: issueNumber,
      mode,
      ...(trimmedReply !== undefined ? { replyBody: trimmedReply } : {}),
    },
  }
}

export function parseAppFlags(argv: readonly string[]): {
  smoke: boolean
  uiTest: boolean
  screenshotPath: string | null
} {
  let screenshotPath: string | null = null

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--screenshot') {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        const trimmed = next.trim()
        if (trimmed.length > 0) {
          screenshotPath = trimmed
        }
        i += 1
      }
    } else if (arg.startsWith('--screenshot=')) {
      const trimmed = arg.slice('--screenshot='.length).trim()
      if (trimmed.length > 0) {
        screenshotPath = trimmed
      }
    }
  }

  return {
    smoke: argv.includes('--smoke'),
    uiTest: argv.includes('--ui-test'),
    screenshotPath,
  }
}

export function parseSmokeFlags(argv: readonly string[]): { smoke: boolean } {
  return { smoke: parseAppFlags(argv).smoke }
}
