import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const CONFIG_FILE_NAME = 'dark-factory-desktop.config.json'
export const MIN_POLL_INTERVAL_SECONDS = 5
export const MAX_POLL_INTERVAL_SECONDS = 3600
export const DEFAULT_FACTORY_COMMAND = ['npm', 'run', 'df:local-run', '--'] as const

const APP_DIR_NAME = 'dark-factory-desktop'

const ALLOWED_KEYS = new Set([
  'watchedRepos',
  'agentEvePath',
  'allowedUsers',
  'pollIntervalSeconds',
  'factoryCommand',
  'workspaceRoot',
  'allowRemoteStore',
  'statePath',
])

const FORBIDDEN_SECRET_KEYS = new Set(
  [
    'githubToken',
    'github_token',
    'token',
    'pat',
    'secret',
    'apiKey',
    'api_key',
    'password',
    'credentials',
  ].map((key) => key.toLowerCase()),
)

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const GITHUB_USERNAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/

export interface AppConfig {
  watchedRepos: string[]
  agentEvePath: string
  allowedUsers: string[]
  pollIntervalSeconds: number
  factoryCommand: string[]
  workspaceRoot?: string
  allowRemoteStore?: boolean
  statePath?: string
}

export interface ResolveConfigPathOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  homedir?: string
}

export interface LoadConfigOptions extends ResolveConfigPathOptions {
  configPath?: string
}

export class ConfigError extends Error {
  readonly issues: readonly string[]
  readonly configPath?: string

  constructor(issues: readonly string[], configPath?: string) {
    const header = configPath ? `Invalid configuration (${configPath}):` : 'Invalid configuration:'
    const details = issues.map((issue) => `- ${issue}`).join('\n')
    super(`${header}\n${details}`)
    this.name = 'ConfigError'
    this.issues = [...issues]
    this.configPath = configPath
  }
}

export function resolveConfigPath(options?: ResolveConfigPathOptions): string {
  const env = options?.env ?? process.env
  const platform = options?.platform ?? process.platform
  const homedir = options?.homedir ?? os.homedir()

  const override = env.DFD_CONFIG_PATH?.trim()
  if (override) {
    return path.resolve(override)
  }

  if (platform === 'win32') {
    const base = env.APPDATA?.trim() || path.win32.join(homedir, 'AppData', 'Roaming')
    return path.win32.join(base, APP_DIR_NAME, CONFIG_FILE_NAME)
  }

  if (platform === 'darwin') {
    return path.posix.join(
      homedir,
      'Library',
      'Application Support',
      APP_DIR_NAME,
      CONFIG_FILE_NAME,
    )
  }

  const base = env.XDG_CONFIG_HOME?.trim() || path.posix.join(homedir, '.config')
  return path.posix.join(base, APP_DIR_NAME, CONFIG_FILE_NAME)
}

function validateWatchedRepos(value: unknown, issues: string[]): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    issues.push('Field "watchedRepos" must be a non-empty array of "owner/repo" strings.')
    return []
  }

  const normalized: string[] = []
  const seen = new Set<string>()

  for (let i = 0; i < value.length; i += 1) {
    const item = value[i]
    if (typeof item !== 'string') {
      issues.push(`Field "watchedRepos[${i}]" must be a string in "owner/repo" format.`)
      continue
    }

    const trimmed = item.trim()
    const [owner, repo] = trimmed.split('/')
    if (
      !REPO_PATTERN.test(trimmed) ||
      owner === '.' ||
      owner === '..' ||
      repo === '.' ||
      repo === '..'
    ) {
      issues.push(
        `Field "watchedRepos[${i}]" ("${trimmed}") must be a valid "owner/repo" identifier.`,
      )
      continue
    }

    const key = trimmed.toLowerCase()
    if (seen.has(key)) {
      issues.push(`Field "watchedRepos[${i}]" ("${trimmed}") is a duplicate repository.`)
      continue
    }

    seen.add(key)
    normalized.push(trimmed)
  }

  return normalized
}

function validateAgentEvePath(value: unknown, issues: string[]): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    issues.push('Field "agentEvePath" must be a non-empty string.')
    return ''
  }

  return value.trim()
}

function validateAllowedUsers(value: unknown, issues: string[]): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    issues.push('Field "allowedUsers" must be a non-empty array of GitHub usernames.')
    return []
  }

  const normalized: string[] = []
  const seen = new Set<string>()

  for (let i = 0; i < value.length; i += 1) {
    const item = value[i]
    if (typeof item !== 'string') {
      issues.push(`Field "allowedUsers[${i}]" must be a GitHub username string.`)
      continue
    }

    const trimmed = item.trim()
    if (!GITHUB_USERNAME_PATTERN.test(trimmed)) {
      issues.push(`Field "allowedUsers[${i}]" ("${trimmed}") is not a valid GitHub username.`)
      continue
    }

    const key = trimmed.toLowerCase()
    if (seen.has(key)) {
      issues.push(`Field "allowedUsers[${i}]" ("${trimmed}") is a duplicate username.`)
      continue
    }

    seen.add(key)
    normalized.push(trimmed)
  }

  return normalized
}

function validatePollIntervalSeconds(value: unknown, issues: string[]): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_POLL_INTERVAL_SECONDS ||
    value > MAX_POLL_INTERVAL_SECONDS
  ) {
    issues.push(
      `Field "pollIntervalSeconds" must be an integer between ${MIN_POLL_INTERVAL_SECONDS} and ${MAX_POLL_INTERVAL_SECONDS}.`,
    )
    return MIN_POLL_INTERVAL_SECONDS
  }

  return value
}

function validateFactoryCommand(value: unknown, issues: string[]): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    issues.push('Field "factoryCommand" must be a non-empty array of non-empty strings.')
    return []
  }

  const normalized: string[] = []

  for (let i = 0; i < value.length; i += 1) {
    const item = value[i]
    if (typeof item !== 'string' || item.trim().length === 0) {
      issues.push(`Field "factoryCommand[${i}]" must be a non-empty string.`)
      continue
    }

    normalized.push(item.trim())
  }

  return normalized
}

function validateOptionalNonEmptyString(
  fieldName: string,
  value: unknown,
  issues: string[],
): string | undefined {
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    issues.push(`Field "${fieldName}" must be a non-empty string when provided.`)
    return undefined
  }

  return value.trim()
}

function validateAllowRemoteStore(value: unknown, issues: string[]): boolean | undefined {
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'boolean') {
    issues.push('Field "allowRemoteStore" must be a boolean when provided.')
    return undefined
  }

  return value
}

export function validateConfig(raw: unknown, configPath?: string): AppConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigError(['Configuration must be a JSON object.'], configPath)
  }

  const record = raw as Record<string, unknown>
  const issues: string[] = []
  const allowedFieldsList = [...ALLOWED_KEYS].join(', ')

  for (const key of Object.keys(record)) {
    if (!ALLOWED_KEYS.has(key)) {
      if (FORBIDDEN_SECRET_KEYS.has(key.toLowerCase())) {
        issues.push(
          `Field "${key}" is not allowed: never store tokens or secrets in ${CONFIG_FILE_NAME}. Store your GitHub token in the OS keychain with "npm run setup".`,
        )
      } else {
        issues.push(`Unknown field "${key}". Allowed fields: ${allowedFieldsList}.`)
      }
    }
  }

  const watchedRepos = validateWatchedRepos(record.watchedRepos, issues)
  const agentEvePath = validateAgentEvePath(record.agentEvePath, issues)
  const allowedUsers = validateAllowedUsers(record.allowedUsers, issues)
  const pollIntervalSeconds = validatePollIntervalSeconds(record.pollIntervalSeconds, issues)
  const factoryCommand = validateFactoryCommand(record.factoryCommand, issues)
  const workspaceRoot = validateOptionalNonEmptyString(
    'workspaceRoot',
    record.workspaceRoot,
    issues,
  )
  const allowRemoteStore = validateAllowRemoteStore(record.allowRemoteStore, issues)
  const statePath = validateOptionalNonEmptyString('statePath', record.statePath, issues)

  if (issues.length > 0) {
    throw new ConfigError(issues, configPath)
  }

  return {
    watchedRepos,
    agentEvePath,
    allowedUsers,
    pollIntervalSeconds,
    factoryCommand,
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    ...(allowRemoteStore !== undefined ? { allowRemoteStore } : {}),
    ...(statePath !== undefined ? { statePath } : {}),
  }
}

export function loadConfig(options?: LoadConfigOptions): AppConfig {
  const filePath = options?.configPath ?? resolveConfigPath(options)

  let content: string
  try {
    content = readFileSync(filePath, 'utf8')
  } catch (error) {
    const errno = error as NodeJS.ErrnoException
    if (errno.code === 'ENOENT') {
      throw new ConfigError(
        [
          `Configuration file not found at "${filePath}". Create it with watchedRepos, agentEvePath, allowedUsers, pollIntervalSeconds, and factoryCommand (or set DFD_CONFIG_PATH).`,
        ],
        filePath,
      )
    }

    const message = error instanceof Error ? error.message : String(error)
    throw new ConfigError(
      [`Failed to read configuration file at "${filePath}": ${message}`],
      filePath,
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new ConfigError([`Configuration file is not valid JSON: ${message}`], filePath)
  }

  return validateConfig(parsed, filePath)
}
