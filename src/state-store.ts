import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SafeLogger } from './logger.js'
import type { SourceEvent } from './source.js'

export const STATE_FILE_NAME = 'dark-factory-desktop.state.json'
export const STATE_SCHEMA_VERSION = 1
export const MAX_HANDLED_COMMENT_IDS_PER_ISSUE = 200

const MAX_RENAME_ATTEMPTS = 5
const RENAME_RETRY_DELAY_MS = 10

export class StateStoreError extends Error {
  readonly statePath?: string

  constructor(message: string, statePath?: string) {
    super(message)
    this.name = 'StateStoreError'
    this.statePath = statePath
  }
}

export interface IssueStateRecord {
  lastHandledCommentId: string | null
  handledCommentIds: string[]
  lastHandledStartTimestamp?: string
  updatedAt: string
}

export interface PersistedStateFile {
  version: 1
  issues: Record<string, IssueStateRecord>
}

export interface ResolveStatePathOptions {
  statePath?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  homedir?: string
}

export interface CreateStateStoreOptions extends ResolveStatePathOptions {
  logger?: SafeLogger
  now?: () => Date
}

export interface StateStore {
  readonly filePath: string
  getLastHandledCommentId(repo: string, issue: number): string | null
  hasHandled(event: SourceEvent): boolean
  markHandled(event: SourceEvent): void
}

export type DispatchResult<T> =
  { status: 'skipped'; reason: 'already-handled' } | { status: 'invoked'; result: T }

export function resolveStatePath(options?: ResolveStatePathOptions): string {
  const env = options?.env ?? process.env
  const platform = options?.platform ?? process.platform
  const homedir = options?.homedir ?? os.homedir()

  const explicit = options?.statePath?.trim()
  if (explicit) {
    return path.resolve(explicit)
  }

  const fromEnv = env.DFD_STATE_PATH?.trim()
  if (fromEnv) {
    return path.resolve(fromEnv)
  }

  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || path.win32.join(homedir, 'AppData', 'Roaming')
    return path.win32.join(appData, 'dark-factory-desktop', STATE_FILE_NAME)
  }

  if (platform === 'darwin') {
    return path.posix.join(
      homedir,
      'Library',
      'Application Support',
      'dark-factory-desktop',
      STATE_FILE_NAME,
    )
  }

  const xdgDataHome = env.XDG_DATA_HOME?.trim() || path.posix.join(homedir, '.local', 'share')
  return path.posix.join(xdgDataHome, 'dark-factory-desktop', STATE_FILE_NAME)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function validatePersistedState(parsed: unknown, filePath: string): PersistedStateFile {
  if (!isPlainObject(parsed)) {
    throw new StateStoreError(
      `Corrupt state store at "${filePath}": root value must be a JSON object`,
      filePath,
    )
  }

  if (parsed.version !== STATE_SCHEMA_VERSION) {
    throw new StateStoreError(
      `Corrupt state store at "${filePath}": expected version ${STATE_SCHEMA_VERSION}, received ${String(parsed.version)}`,
      filePath,
    )
  }

  if (!isPlainObject(parsed.issues)) {
    throw new StateStoreError(
      `Corrupt state store at "${filePath}": "issues" must be a JSON object`,
      filePath,
    )
  }

  const validatedIssues = Object.create(null) as Record<string, IssueStateRecord>

  for (const [key, rawRecord] of Object.entries(parsed.issues)) {
    if (!isPlainObject(rawRecord)) {
      throw new StateStoreError(
        `Corrupt state store at "${filePath}": issue record "${key}" must be an object`,
        filePath,
      )
    }

    const { lastHandledCommentId, handledCommentIds, lastHandledStartTimestamp, updatedAt } =
      rawRecord

    if (lastHandledCommentId !== null && !isNonEmptyString(lastHandledCommentId)) {
      throw new StateStoreError(
        `Corrupt state store at "${filePath}": issue "${key}" has invalid "lastHandledCommentId"`,
        filePath,
      )
    }

    if (!Array.isArray(handledCommentIds) || !handledCommentIds.every(isNonEmptyString)) {
      throw new StateStoreError(
        `Corrupt state store at "${filePath}": issue "${key}" has invalid "handledCommentIds"`,
        filePath,
      )
    }

    if (lastHandledStartTimestamp !== undefined && !isNonEmptyString(lastHandledStartTimestamp)) {
      throw new StateStoreError(
        `Corrupt state store at "${filePath}": issue "${key}" has invalid "lastHandledStartTimestamp"`,
        filePath,
      )
    }

    if (!isNonEmptyString(updatedAt)) {
      throw new StateStoreError(
        `Corrupt state store at "${filePath}": issue "${key}" has invalid "updatedAt"`,
        filePath,
      )
    }

    const record: IssueStateRecord = {
      lastHandledCommentId: lastHandledCommentId === null ? null : lastHandledCommentId.trim(),
      handledCommentIds: handledCommentIds.map((id) => id.trim()),
      updatedAt,
    }

    if (lastHandledStartTimestamp !== undefined) {
      record.lastHandledStartTimestamp = lastHandledStartTimestamp
    }

    validatedIssues[key] = record
  }

  return {
    version: STATE_SCHEMA_VERSION,
    issues: validatedIssues,
  }
}

function loadStateFile(filePath: string): PersistedStateFile {
  let rawText: string
  try {
    rawText = readFileSync(filePath, 'utf8')
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return {
        version: STATE_SCHEMA_VERSION,
        issues: Object.create(null) as Record<string, IssueStateRecord>,
      }
    }
    throw new StateStoreError(
      `Failed to read state store at "${filePath}": ${getErrorMessage(error)}`,
      filePath,
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    throw new StateStoreError(
      `Corrupt state store at "${filePath}" (invalid JSON): ${getErrorMessage(error)}`,
      filePath,
    )
  }

  return validatePersistedState(parsed, filePath)
}

function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4)
  const view = new Int32Array(sab)
  Atomics.wait(view, 0, 0, ms)
}

function renameWithRetry(tmpPath: string, filePath: string): void {
  for (let attempt = 1; attempt <= MAX_RENAME_ATTEMPTS; attempt += 1) {
    try {
      renameSync(tmpPath, filePath)
      return
    } catch (error) {
      const code = getErrorCode(error)
      const isTransient = code === 'EPERM' || code === 'EBUSY'
      if (!isTransient || attempt === MAX_RENAME_ATTEMPTS) {
        throw error
      }
      sleepSync(RENAME_RETRY_DELAY_MS)
    }
  }
}

function writeStateAtomically(filePath: string, data: PersistedStateFile): void {
  const dir = path.dirname(filePath)
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  const payload = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8')

  let fd: number | undefined
  try {
    mkdirSync(dir, { recursive: true })
    fd = openSync(tmpPath, 'wx', 0o600)

    let offset = 0
    while (offset < payload.length) {
      const written = writeSync(fd, payload, offset, payload.length - offset)
      offset += written
    }

    fsyncSync(fd)
    closeSync(fd)
    fd = undefined

    if (process.platform !== 'win32') {
      chmodSync(tmpPath, 0o600)
    }

    renameWithRetry(tmpPath, filePath)
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore secondary close error
      }
    }
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // Ignore secondary cleanup error
    }
    throw new StateStoreError(
      `Failed to write state store at "${filePath}": ${getErrorMessage(error)}`,
      filePath,
    )
  }
}

function issueKey(repo: string, issue: number): string {
  return `${repo.trim().toLowerCase()}#${issue}`
}

function cloneRecord(record: IssueStateRecord): IssueStateRecord {
  const copy: IssueStateRecord = {
    lastHandledCommentId: record.lastHandledCommentId,
    handledCommentIds: [...record.handledCommentIds],
    updatedAt: record.updatedAt,
  }
  if (record.lastHandledStartTimestamp !== undefined) {
    copy.lastHandledStartTimestamp = record.lastHandledStartTimestamp
  }
  return copy
}

export function createStateStore(options?: CreateStateStoreOptions): StateStore {
  const filePath = resolveStatePath(options)
  const now = options?.now ?? (() => new Date())

  options?.logger?.info(`State store path: ${filePath}`)

  const state = loadStateFile(filePath)

  return {
    filePath,

    getLastHandledCommentId(repo: string, issue: number): string | null {
      return state.issues[issueKey(repo, issue)]?.lastHandledCommentId ?? null
    },

    hasHandled(event: SourceEvent): boolean {
      const record = state.issues[issueKey(event.repo, event.issue)]
      if (!record) {
        return false
      }

      if (event.type === 'comment-created') {
        const id = event.commentId.trim()
        return record.lastHandledCommentId === id || record.handledCommentIds.includes(id)
      }

      return record.lastHandledStartTimestamp === event.timestamp.trim()
    },

    markHandled(event: SourceEvent): void {
      if (event.type === 'comment-created' && event.commentId.trim().length === 0) {
        throw new StateStoreError(
          `Cannot mark comment-created event with empty commentId for ${event.repo}#${event.issue}`,
          filePath,
        )
      }

      if (event.type === 'issue-labelled' && event.timestamp.trim().length === 0) {
        throw new StateStoreError(
          'Cannot mark issue-labelled event handled: timestamp must be a non-empty string.',
          filePath,
        )
      }

      const key = issueKey(event.repo, event.issue)
      const existing = state.issues[key]
      const previousRecord = existing ? cloneRecord(existing) : undefined

      const nextRecord: IssueStateRecord = existing
        ? cloneRecord(existing)
        : {
            lastHandledCommentId: null,
            handledCommentIds: [],
            updatedAt: now().toISOString(),
          }

      if (event.type === 'comment-created') {
        const trimmedId = event.commentId.trim()
        nextRecord.lastHandledCommentId = trimmedId
        if (!nextRecord.handledCommentIds.includes(trimmedId)) {
          nextRecord.handledCommentIds.push(trimmedId)
          if (nextRecord.handledCommentIds.length > MAX_HANDLED_COMMENT_IDS_PER_ISSUE) {
            nextRecord.handledCommentIds.splice(
              0,
              nextRecord.handledCommentIds.length - MAX_HANDLED_COMMENT_IDS_PER_ISSUE,
            )
          }
        }
      } else {
        nextRecord.lastHandledStartTimestamp = event.timestamp.trim()
      }

      nextRecord.updatedAt = now().toISOString()
      state.issues[key] = nextRecord

      try {
        writeStateAtomically(filePath, state)
      } catch (error) {
        if (previousRecord) {
          state.issues[key] = previousRecord
        } else {
          delete state.issues[key]
        }
        throw error
      }
    },
  }
}

export async function dispatchEventIdempotently<T>(
  store: StateStore,
  event: SourceEvent,
  invoke: (event: SourceEvent) => Promise<T>,
): Promise<DispatchResult<T>> {
  if (store.hasHandled(event)) {
    return { status: 'skipped', reason: 'already-handled' }
  }

  store.markHandled(event)
  const result = await invoke(event)
  return { status: 'invoked', result }
}
