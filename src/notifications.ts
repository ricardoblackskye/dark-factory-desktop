import os from 'node:os'
import path from 'node:path'
import type { FactoryRunCompletedResult } from './factory-runner.js'
import { redactSecrets, type SafeLogger } from './logger.js'

export const DEFAULT_GITHUB_WEB_URL = 'https://github.com'
export const DEFAULT_MAX_SEEN_NOTIFICATION_KEYS = 500
export const MAX_RECENT_NOTIFICATIONS = 20

const MAX_BODY_LENGTH = 200
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const ISSUE_PATH_PATTERN = /\/issues\/\d+(?:\/)?$/
const PLAN_MARKER = '<!-- dark-factory:plan -->'
const PLAN_LOG_PATTERN = /plan\s+(?:posted|ready|parked|awaiting\s+approval)/i
const QUESTION_LOG_PATTERN =
  /\bneeds-answer\b|awaiting\s+(?:human\s+)?(?:answer|reply|input)|parked\s+(?:with\s+a\s+)?question/i
const BLOCKED_LOG_PATTERN = /\brun\s+blocked\b|\bstatus\s*[:=]\s*blocked\b|\bclaim\s+held\b/i

export type NotificationKind = 'plan-ready' | 'run-blocked' | 'question' | 'done'

export interface FactoryNotification {
  kind: NotificationKind
  repo: string
  issue: number
  url: string
  title: string
  body: string
  dedupeKey: string
  timestamp: string
}

export interface FormatNotificationInput {
  kind: NotificationKind
  repo: string
  issue: number
  detail?: string
  dedupeKey: string
  timestamp?: string
  webBaseUrl?: string
  secrets?: Iterable<string>
}

export interface NotificationDispatcherOptions {
  showNotification: (notification: FactoryNotification, onClick: () => void) => void
  openExternal: (url: string) => void | Promise<void>
  logger?: SafeLogger
  maxSeenKeys?: number
}

export interface NotificationDispatcher {
  notify(notification: FactoryNotification): boolean
  hasNotified(dedupeKey: string): boolean
  getRecent(): FactoryNotification[]
}

export interface ResolveLogsDirOptions {
  logsDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  homedir?: string
}

const DEFAULT_BODIES: Record<NotificationKind, string> = {
  'plan-ready': 'A plan is ready and awaiting your approval. Click to open the issue.',
  'run-blocked': 'The Dark Factory run is blocked and needs attention. Click to open the issue.',
  question: 'Eve posted a question on this issue. Click to answer in GitHub.',
  done: 'The Dark Factory run finished. Click to view the issue.',
}

function formatTitle(kind: NotificationKind, repo: string, issue: number): string {
  switch (kind) {
    case 'plan-ready':
      return `Plan ready: ${repo}#${issue}`
    case 'run-blocked':
      return `Run blocked: ${repo}#${issue}`
    case 'question':
      return `Question on ${repo}#${issue}`
    case 'done':
      return `Run complete: ${repo}#${issue}`
  }
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function isSafeExternalIssueUrl(url: string): boolean {
  if (typeof url !== 'string' || url.trim().length === 0) {
    return false
  }

  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }

  return (
    parsed.protocol === 'https:' &&
    parsed.hostname.length > 0 &&
    parsed.username === '' &&
    parsed.password === '' &&
    ISSUE_PATH_PATTERN.test(parsed.pathname)
  )
}

export function buildIssueUrl(
  repo: string,
  issue: number,
  webBaseUrl = DEFAULT_GITHUB_WEB_URL,
): string {
  const trimmedRepo = typeof repo === 'string' ? repo.trim() : ''
  const [owner, repoName] = trimmedRepo.split('/')
  if (
    !REPO_PATTERN.test(trimmedRepo) ||
    owner === '.' ||
    owner === '..' ||
    repoName === '.' ||
    repoName === '..'
  ) {
    throw new Error(`Invalid repository identifier "${trimmedRepo}". Expected "owner/repo".`)
  }

  if (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue <= 0) {
    throw new Error(`Invalid issue number "${String(issue)}". Expected a positive safe integer.`)
  }

  const base = (typeof webBaseUrl === 'string' ? webBaseUrl.trim() : '').replace(/\/+$/, '')
  const url = `${base}/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/issues/${issue}`

  if (!isSafeExternalIssueUrl(url)) {
    throw new Error(`Refusing to build unsafe issue URL from base "${webBaseUrl}".`)
  }

  return url
}

export function formatNotification(input: FormatNotificationInput): FactoryNotification {
  const dedupeKey = typeof input.dedupeKey === 'string' ? input.dedupeKey.trim() : ''
  if (dedupeKey.length === 0) {
    throw new Error('Notification dedupeKey must be a non-empty string.')
  }

  const repo = typeof input.repo === 'string' ? input.repo.trim() : ''
  const url = buildIssueUrl(repo, input.issue, input.webBaseUrl)

  const trimmedDetail = typeof input.detail === 'string' ? input.detail.trim() : ''
  let body: string
  if (trimmedDetail.length === 0) {
    body = DEFAULT_BODIES[input.kind]
  } else {
    const collapsed = redactSecrets(trimmedDetail, input.secrets).replace(/\s+/g, ' ').trim()
    body =
      collapsed.length > MAX_BODY_LENGTH ? `${collapsed.slice(0, MAX_BODY_LENGTH - 1)}…` : collapsed
  }

  const timestamp = input.timestamp?.trim() || new Date().toISOString()

  return {
    kind: input.kind,
    repo,
    issue: input.issue,
    url,
    title: formatTitle(input.kind, repo, input.issue),
    body,
    dedupeKey,
    timestamp,
  }
}

export function classifyRunOutcome(
  result: FactoryRunCompletedResult,
  logContent?: string,
): { kind: NotificationKind; detail: string } {
  if (!result.ok) {
    return {
      kind: 'run-blocked',
      detail: `Factory run failed (exitCode=${String(result.exitCode)}, signal=${result.signal ?? 'null'})`,
    }
  }

  const text = logContent ?? ''
  if (text.includes(PLAN_MARKER) || PLAN_LOG_PATTERN.test(text)) {
    return {
      kind: 'plan-ready',
      detail: 'Plan posted and awaiting approval.',
    }
  }

  if (QUESTION_LOG_PATTERN.test(text)) {
    return {
      kind: 'question',
      detail: 'Run parked with a question awaiting your reply.',
    }
  }

  if (BLOCKED_LOG_PATTERN.test(text)) {
    return {
      kind: 'run-blocked',
      detail: 'Run reported blocked status.',
    }
  }

  return {
    kind: 'done',
    detail: `Factory ${result.mode} run finished cleanly.`,
  }
}

export function createNotificationDispatcher(
  options: NotificationDispatcherOptions,
): NotificationDispatcher {
  const maxSeenKeys = options.maxSeenKeys ?? DEFAULT_MAX_SEEN_NOTIFICATION_KEYS
  if (
    typeof maxSeenKeys !== 'number' ||
    !Number.isFinite(maxSeenKeys) ||
    !Number.isInteger(maxSeenKeys) ||
    maxSeenKeys < 1
  ) {
    throw new Error(`Invalid maxSeenKeys "${String(maxSeenKeys)}". Expected a finite integer >= 1.`)
  }

  const seenKeys = new Set<string>()
  const recent: FactoryNotification[] = []

  return {
    notify(notification: FactoryNotification): boolean {
      const key = notification.dedupeKey.trim()
      if (key.length === 0) {
        throw new Error('Notification dedupeKey must be a non-empty string.')
      }

      if (seenKeys.has(key)) {
        return false
      }

      const cloned: FactoryNotification = {
        ...notification,
        dedupeKey: key,
      }

      seenKeys.add(key)
      if (seenKeys.size > maxSeenKeys) {
        const oldestKey = seenKeys.values().next().value
        if (oldestKey !== undefined) {
          seenKeys.delete(oldestKey)
        }
      }

      recent.unshift(cloned)
      if (recent.length > MAX_RECENT_NOTIFICATIONS) {
        recent.length = MAX_RECENT_NOTIFICATIONS
      }

      const onClick = (): void => {
        if (!isSafeExternalIssueUrl(cloned.url)) {
          options.logger?.error(
            `Blocked opening unsafe notification URL for ${cloned.repo}#${cloned.issue}`,
          )
          return
        }

        void Promise.resolve()
          .then(() => options.openExternal(cloned.url))
          .catch((error: unknown) => {
            options.logger?.error(
              `Failed to open notification URL for ${cloned.repo}#${cloned.issue}: ${getErrorMessage(error)}`,
            )
          })
      }

      try {
        options.showNotification({ ...cloned }, onClick)
      } catch (error) {
        options.logger?.error(
          `Failed to display notification for ${cloned.repo}#${cloned.issue}: ${getErrorMessage(error)}`,
        )
      }

      return true
    },

    hasNotified(dedupeKey: string): boolean {
      return seenKeys.has(dedupeKey.trim())
    },

    getRecent(): FactoryNotification[] {
      return recent.map((item) => ({ ...item }))
    },
  }
}

export function resolveLogsDir(options?: ResolveLogsDirOptions): string {
  const env = options?.env ?? process.env
  const platform = options?.platform ?? process.platform
  const homedir = options?.homedir ?? os.homedir()

  const explicit = options?.logsDir?.trim()
  if (explicit) {
    return path.resolve(explicit)
  }

  const fromEnv = env.DFD_LOGS_DIR?.trim()
  if (fromEnv) {
    return path.resolve(fromEnv)
  }

  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || path.win32.join(homedir, 'AppData', 'Roaming')
    return path.win32.join(appData, 'dark-factory-desktop', 'logs')
  }

  if (platform === 'darwin') {
    return path.posix.join(
      homedir,
      'Library',
      'Application Support',
      'dark-factory-desktop',
      'logs',
    )
  }

  const xdgDataHome = env.XDG_DATA_HOME?.trim() || path.posix.join(homedir, '.local', 'share')
  return path.posix.join(xdgDataHome, 'dark-factory-desktop', 'logs')
}
