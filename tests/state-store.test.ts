import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createSafeLogger } from '../src/logger.js'
import type { CommentCreatedEvent, IssueLabelledEvent, SourceEvent } from '../src/source.js'
import {
  createStateStore,
  dispatchEventIdempotently,
  MAX_HANDLED_COMMENT_IDS_PER_ISSUE,
  resolveStatePath,
  STATE_FILE_NAME,
  STATE_SCHEMA_VERSION,
  StateStoreError,
} from '../src/state-store.js'

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dfd-state-store-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true })
    })
}

function makeCommentEvent(overrides: Partial<CommentCreatedEvent> = {}): CommentCreatedEvent {
  return {
    type: 'comment-created',
    repo: 'acme/widget',
    issue: 42,
    commentId: '9001',
    author: 'alice',
    body: 'Please fix the bug',
    timestamp: '2026-04-01T10:00:00Z',
    ...overrides,
  }
}

function makeLabelEvent(overrides: Partial<IssueLabelledEvent> = {}): IssueLabelledEvent {
  return {
    type: 'issue-labelled',
    repo: 'acme/widget',
    issue: 42,
    label: 'dark-factory',
    commentId: null,
    author: 'alice',
    body: 'Issue body',
    timestamp: '2026-04-01T09:00:00Z',
    ...overrides,
  }
}

describe('state-store constants and error', () => {
  it('exports expected constants and StateStoreError metadata', () => {
    expect(STATE_FILE_NAME).toBe('dark-factory-desktop.state.json')
    expect(STATE_SCHEMA_VERSION).toBe(1)
    expect(MAX_HANDLED_COMMENT_IDS_PER_ISSUE).toBe(200)

    const err = new StateStoreError('bad state', '/tmp/state.json')
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('StateStoreError')
    expect(err.message).toBe('bad state')
    expect(err.statePath).toBe('/tmp/state.json')
  })
})

describe('AC5: resolveStatePath and startup logging', () => {
  it('prioritizes explicit statePath over env and OS defaults', () => {
    const resolved = resolveStatePath({
      statePath: '  ./custom/state.json  ',
      env: { DFD_STATE_PATH: '/env/state.json', APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' },
      platform: 'win32',
      homedir: 'C:\\Users\\dev',
    })

    expect(resolved).toBe(path.resolve('./custom/state.json'))
  })

  it('uses DFD_STATE_PATH when explicit statePath is omitted or blank', () => {
    const resolved = resolveStatePath({
      statePath: '   ',
      env: { DFD_STATE_PATH: '  ./from-env/state.json  ' },
      platform: 'linux',
      homedir: '/home/dev',
    })

    expect(resolved).toBe(path.resolve('./from-env/state.json'))
  })

  it('resolves Windows OS app-data path with and without APPDATA', () => {
    const withAppData = resolveStatePath({
      env: { APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' },
      platform: 'win32',
      homedir: 'C:\\Users\\dev',
    })
    expect(withAppData).toBe(
      path.win32.join('C:\\Users\\dev\\AppData\\Roaming', 'dark-factory-desktop', STATE_FILE_NAME),
    )

    const withoutAppData = resolveStatePath({
      env: { APPDATA: '   ' },
      platform: 'win32',
      homedir: 'C:\\Users\\dev',
    })
    expect(withoutAppData).toBe(
      path.win32.join(
        'C:\\Users\\dev',
        'AppData',
        'Roaming',
        'dark-factory-desktop',
        STATE_FILE_NAME,
      ),
    )
  })

  it('resolves macOS OS app-data path', () => {
    const resolved = resolveStatePath({
      env: {},
      platform: 'darwin',
      homedir: '/Users/dev',
    })

    expect(resolved).toBe(
      path.posix.join(
        '/Users/dev',
        'Library',
        'Application Support',
        'dark-factory-desktop',
        STATE_FILE_NAME,
      ),
    )
  })

  it('resolves Linux OS app-data path with and without XDG_DATA_HOME', () => {
    const withXdg = resolveStatePath({
      env: { XDG_DATA_HOME: '/custom/data' },
      platform: 'linux',
      homedir: '/home/dev',
    })
    expect(withXdg).toBe(path.posix.join('/custom/data', 'dark-factory-desktop', STATE_FILE_NAME))

    const withoutXdg = resolveStatePath({
      env: {},
      platform: 'linux',
      homedir: '/home/dev',
    })
    expect(withoutXdg).toBe(
      path.posix.join('/home/dev', '.local', 'share', 'dark-factory-desktop', STATE_FILE_NAME),
    )
  })

  it('logs the resolved state store path at startup via logger.info', async () => {
    await withTempDir((dir) => {
      const statePath = path.join(dir, 'nested', STATE_FILE_NAME)
      const infoLines: string[] = []
      const logger = createSafeLogger({
        writeInfo: (line) => infoLines.push(line),
        writeError: () => {},
      })

      const store = createStateStore({ statePath, logger })

      expect(store.filePath).toBe(path.resolve(statePath))
      expect(infoLines).toContain(`State store path: ${path.resolve(statePath)}`)
    })
  })
})

describe('AC1: restart persistence', () => {
  it('persists handled comment-created events across store restarts and skips replay', async () => {
    await withTempDir(async (dir) => {
      const statePath = path.join(dir, STATE_FILE_NAME)
      const event = makeCommentEvent({ commentId: '9001' })
      let invokeCount = 0

      const store1 = createStateStore({ statePath })
      expect(store1.getLastHandledCommentId('acme/widget', 42)).toBeNull()
      expect(store1.hasHandled(event)).toBe(false)

      const first = await dispatchEventIdempotently(store1, event, async () => {
        invokeCount += 1
        return 'ok'
      })
      expect(first).toEqual({ status: 'invoked', result: 'ok' })
      expect(invokeCount).toBe(1)

      const store2 = createStateStore({ statePath })
      expect(store2.getLastHandledCommentId('acme/widget', 42)).toBe('9001')
      expect(store2.hasHandled(event)).toBe(true)

      const replay = await dispatchEventIdempotently(store2, event, async () => {
        invokeCount += 1
        return 'should-not-run'
      })
      expect(replay).toEqual({ status: 'skipped', reason: 'already-handled' })
      expect(invokeCount).toBe(1)
    })
  })

  it('persists issue-labelled events across restarts and normalizes repo casing', async () => {
    await withTempDir((dir) => {
      const statePath = path.join(dir, STATE_FILE_NAME)
      const labelEvent = makeLabelEvent({ repo: 'Acme/Widget' })

      const store1 = createStateStore({ statePath })
      expect(store1.hasHandled(labelEvent)).toBe(false)
      store1.markHandled(labelEvent)

      const store2 = createStateStore({ statePath })
      expect(store2.hasHandled(makeLabelEvent({ repo: 'acme/widget' }))).toBe(true)
      expect(
        store2.hasHandled(
          makeLabelEvent({ repo: 'acme/widget', timestamp: '2026-04-02T09:00:00Z' }),
        ),
      ).toBe(false)
    })
  })
})

describe('AC2: duplicate event suppression and distinct comment progression', () => {
  it('invokes once for sequential, concurrent, and post-restart duplicates; invokes again for new commentId and skips out-of-order replay', async () => {
    await withTempDir(async (dir) => {
      const statePath = path.join(dir, STATE_FILE_NAME)
      const store1 = createStateStore({ statePath })
      const event9001 = makeCommentEvent({ commentId: '9001' })
      let invokeCount = 0

      const invoke = async (ev: SourceEvent): Promise<string> => {
        invokeCount += 1
        await new Promise((resolve) => setTimeout(resolve, 10))
        return `handled:${ev.commentId}`
      }

      // Concurrent duplicate dispatch
      const [r1, r2] = await Promise.all([
        dispatchEventIdempotently(store1, event9001, invoke),
        dispatchEventIdempotently(store1, event9001, invoke),
      ])
      expect(invokeCount).toBe(1)
      expect([r1.status, r2.status].sort()).toEqual(['invoked', 'skipped'])

      // Sequential duplicate dispatch
      const r3 = await dispatchEventIdempotently(store1, event9001, invoke)
      expect(r3).toEqual({ status: 'skipped', reason: 'already-handled' })
      expect(invokeCount).toBe(1)

      // Simulated restart duplicate dispatch
      const store2 = createStateStore({ statePath })
      const r4 = await dispatchEventIdempotently(store2, event9001, invoke)
      expect(r4).toEqual({ status: 'skipped', reason: 'already-handled' })
      expect(invokeCount).toBe(1)

      // Distinct commentId on same issue invokes again
      const event9002 = makeCommentEvent({ commentId: '9002' })
      const r5 = await dispatchEventIdempotently(store2, event9002, invoke)
      expect(r5).toEqual({ status: 'invoked', result: 'handled:9002' })
      expect(invokeCount).toBe(2)
      expect(store2.getLastHandledCommentId('acme/widget', 42)).toBe('9002')

      // Out-of-order re-delivery of 9001 after 9002 is still skipped
      const r6 = await dispatchEventIdempotently(store2, event9001, invoke)
      expect(r6).toEqual({ status: 'skipped', reason: 'already-handled' })
      expect(invokeCount).toBe(2)
    })
  })

  it('caps handledCommentIds per issue at MAX_HANDLED_COMMENT_IDS_PER_ISSUE and rejects blank commentId', async () => {
    await withTempDir((dir) => {
      const statePath = path.join(dir, STATE_FILE_NAME)
      const store = createStateStore({
        statePath,
        now: () => new Date('2026-04-01T12:00:00.000Z'),
      })

      expect(() => store.markHandled(makeCommentEvent({ commentId: '   ' }))).toThrow(
        StateStoreError,
      )

      for (let i = 1; i <= MAX_HANDLED_COMMENT_IDS_PER_ISSUE + 5; i += 1) {
        store.markHandled(makeCommentEvent({ commentId: `c-${i}` }))
      }

      const raw = JSON.parse(readFileSync(statePath, 'utf8'))
      const rec = raw.issues['acme/widget#42']
      expect(rec.handledCommentIds).toHaveLength(MAX_HANDLED_COMMENT_IDS_PER_ISSUE)
      expect(rec.handledCommentIds[0]).toBe('c-6')
      expect(rec.handledCommentIds[MAX_HANDLED_COMMENT_IDS_PER_ISSUE - 1]).toBe(
        `c-${MAX_HANDLED_COMMENT_IDS_PER_ISSUE + 5}`,
      )
      expect(rec.lastHandledCommentId).toBe(`c-${MAX_HANDLED_COMMENT_IDS_PER_ISSUE + 5}`)
      expect(rec.updatedAt).toBe('2026-04-01T12:00:00.000Z')
    })
  })
})

describe('AC3: atomic write and strict corrupt-file refusal', () => {
  it('writes formatted version-1 JSON without leaving temp files and sets 0600 on POSIX', async () => {
    await withTempDir((dir) => {
      const nestedDir = path.join(dir, 'sub', 'dir')
      const statePath = path.join(nestedDir, STATE_FILE_NAME)
      const store = createStateStore({ statePath })

      store.markHandled(makeCommentEvent({ commentId: '9001' }))

      const entries = readdirSync(nestedDir)
      expect(entries).toEqual([STATE_FILE_NAME])

      const text = readFileSync(statePath, 'utf8')
      expect(text.endsWith('\n')).toBe(true)
      const parsed = JSON.parse(text)
      expect(parsed.version).toBe(1)
      expect(parsed.issues['acme/widget#42'].lastHandledCommentId).toBe('9001')

      if (process.platform !== 'win32') {
        expect(statSync(statePath).mode & 0o777).toBe(0o600)
      }
    })
  })

  it.each([
    ['corrupt JSON', '{not valid json'],
    ['empty file', ''],
    ['non-object root', '[]'],
    ['wrong schema version', JSON.stringify({ version: 2, issues: {} })],
    ['missing issues', JSON.stringify({ version: 1 })],
    ['array issues', JSON.stringify({ version: 1, issues: [] })],
    ['non-object issue record', JSON.stringify({ version: 1, issues: { 'a/b#1': 'bad' } })],
    [
      'blank lastHandledCommentId',
      JSON.stringify({
        version: 1,
        issues: {
          'a/b#1': {
            lastHandledCommentId: '  ',
            handledCommentIds: [],
            updatedAt: '2026-04-01T00:00:00Z',
          },
        },
      }),
    ],
    [
      'non-array handledCommentIds',
      JSON.stringify({
        version: 1,
        issues: {
          'a/b#1': {
            lastHandledCommentId: null,
            handledCommentIds: '9001',
            updatedAt: '2026-04-01T00:00:00Z',
          },
        },
      }),
    ],
    [
      'blank entry in handledCommentIds',
      JSON.stringify({
        version: 1,
        issues: {
          'a/b#1': {
            lastHandledCommentId: null,
            handledCommentIds: ['9001', ' '],
            updatedAt: '2026-04-01T00:00:00Z',
          },
        },
      }),
    ],
    [
      'empty lastHandledStartTimestamp',
      JSON.stringify({
        version: 1,
        issues: {
          'a/b#1': {
            lastHandledCommentId: null,
            handledCommentIds: [],
            lastHandledStartTimestamp: '',
            updatedAt: '2026-04-01T00:00:00Z',
          },
        },
      }),
    ],
    [
      'missing updatedAt',
      JSON.stringify({
        version: 1,
        issues: {
          'a/b#1': {
            lastHandledCommentId: null,
            handledCommentIds: [],
          },
        },
      }),
    ],
  ])('refuses %s without overwriting or deleting the file', async (_label, rawContent) => {
    await withTempDir((dir) => {
      const statePath = path.join(dir, STATE_FILE_NAME)
      writeFileSync(statePath, rawContent, 'utf8')

      let caught: unknown
      try {
        createStateStore({ statePath })
      } catch (error) {
        caught = error
      }

      expect(caught).toBeInstanceOf(StateStoreError)
      expect((caught as StateStoreError).statePath).toBe(path.resolve(statePath))
      expect((caught as StateStoreError).message).toContain(path.resolve(statePath))
      // Corrupt file on disk must remain untouched
      expect(readFileSync(statePath, 'utf8')).toBe(rawContent)
    })
  })

  it('throws StateStoreError on non-ENOENT read errors', async () => {
    await withTempDir((dir) => {
      const dirAsFilePath = path.join(dir, 'is-a-directory')
      mkdirSync(dirAsFilePath)

      expect(() => createStateStore({ statePath: dirAsFilePath })).toThrow(StateStoreError)
    })
  })

  it('cleans up temp file, preserves committed file, and rolls back in-memory state when renameSync fails', async () => {
    await withTempDir(async (dir) => {
      const statePath = path.join(dir, STATE_FILE_NAME)
      const committedEvent = makeCommentEvent({ commentId: '9001' })
      const failedEventExistingIssue = makeCommentEvent({ commentId: '9002' })
      const failedEventNewIssue = makeCommentEvent({ issue: 99, commentId: '9901' })

      // Commit initial valid state with real fs
      const initialStore = createStateStore({ statePath })
      initialStore.markHandled(committedEvent)
      const committedJson = readFileSync(statePath, 'utf8')

      vi.resetModules()
      const realFs = await vi.importActual<typeof import('node:fs')>('node:fs')
      const renameError = Object.assign(new Error('Simulated disk error'), { code: 'EIO' })

      vi.doMock('node:fs', () => ({
        ...realFs,
        renameSync: vi.fn(() => {
          throw renameError
        }),
      }))

      try {
        const mockedMod = await import('../src/state-store.js')
        const store = mockedMod.createStateStore({ statePath })

        expect(() => store.markHandled(failedEventExistingIssue)).toThrow(mockedMod.StateStoreError)
        expect(store.hasHandled(failedEventExistingIssue)).toBe(false)
        expect(store.getLastHandledCommentId('acme/widget', 42)).toBe('9001')

        expect(() => store.markHandled(failedEventNewIssue)).toThrow(mockedMod.StateStoreError)
        expect(store.hasHandled(failedEventNewIssue)).toBe(false)
        expect(store.getLastHandledCommentId('acme/widget', 99)).toBeNull()

        // Previously committed JSON is intact and no .tmp files remain
        expect(readFileSync(statePath, 'utf8')).toBe(committedJson)
        expect(readdirSync(dir)).toEqual([STATE_FILE_NAME])
      } finally {
        vi.doUnmock('node:fs')
        vi.resetModules()
      }
    })
  })

  it('retries renameSync on transient EPERM/EBUSY errors and succeeds', async () => {
    await withTempDir(async (dir) => {
      const statePath = path.join(dir, STATE_FILE_NAME)

      vi.resetModules()
      const realFs = await vi.importActual<typeof import('node:fs')>('node:fs')
      let attempts = 0

      vi.doMock('node:fs', () => ({
        ...realFs,
        renameSync: vi.fn(
          (
            oldPath: Parameters<typeof realFs.renameSync>[0],
            newPath: Parameters<typeof realFs.renameSync>[1],
          ) => {
            attempts += 1
            if (attempts <= 2) {
              throw Object.assign(new Error('Transient lock'), {
                code: attempts === 1 ? 'EPERM' : 'EBUSY',
              })
            }
            realFs.renameSync(oldPath, newPath)
          },
        ),
      }))

      try {
        const mockedMod = await import('../src/state-store.js')
        const store = mockedMod.createStateStore({ statePath })
        store.markHandled(makeCommentEvent({ commentId: '9001' }))

        expect(attempts).toBe(3)
        expect(store.getLastHandledCommentId('acme/widget', 42)).toBe('9001')
        expect(readdirSync(dir)).toEqual([STATE_FILE_NAME])
      } finally {
        vi.doUnmock('node:fs')
        vi.resetModules()
      }
    })
  })
})

describe('AC4: marked handled immediately upon runner invocation', () => {
  it('persists handled state before invoke resolves and keeps it marked if invoke rejects', async () => {
    await withTempDir(async (dir) => {
      const statePath = path.join(dir, STATE_FILE_NAME)
      const store = createStateStore({ statePath })
      const event1 = makeCommentEvent({ commentId: '9001' })

      let seenInMemoryDuringInvoke = false
      let seenOnDiskDuringInvoke = false

      const res = await dispatchEventIdempotently(store, event1, async () => {
        seenInMemoryDuringInvoke = store.hasHandled(event1)
        const freshStore = createStateStore({ statePath })
        seenOnDiskDuringInvoke = freshStore.hasHandled(event1)
        return 'done'
      })

      expect(res).toEqual({ status: 'invoked', result: 'done' })
      expect(seenInMemoryDuringInvoke).toBe(true)
      expect(seenOnDiskDuringInvoke).toBe(true)

      // Mid-run rejection still keeps the event marked handled
      const event2 = makeCommentEvent({ commentId: '9002' })
      await expect(
        dispatchEventIdempotently(store, event2, async () => {
          throw new Error('runner crashed mid-run')
        }),
      ).rejects.toThrow('runner crashed mid-run')

      expect(store.hasHandled(event2)).toBe(true)
      const restartedStore = createStateStore({ statePath })
      expect(restartedStore.hasHandled(event2)).toBe(true)
    })
  })
})

describe('validation and prototype-pollution guards', () => {
  it('throws StateStoreError on blank/whitespace issue-labelled timestamp without writing a file, and trims valid timestamps', async () => {
    await withTempDir((dir) => {
      const statePath = path.join(dir, STATE_FILE_NAME)
      const store = createStateStore({ statePath })

      for (const badTimestamp of ['', '   ', '\t\n']) {
        let caught: unknown
        try {
          store.markHandled(makeLabelEvent({ timestamp: badTimestamp }))
        } catch (error) {
          caught = error
        }

        expect(caught).toBeInstanceOf(StateStoreError)
        expect((caught as StateStoreError).statePath).toBe(path.resolve(statePath))
        expect((caught as StateStoreError).message).toBe(
          'Cannot mark issue-labelled event handled: timestamp must be a non-empty string.',
        )
        expect(existsSync(statePath)).toBe(false)
      }

      const paddedEvent = makeLabelEvent({ timestamp: '  2026-04-01T09:00:00Z  ' })
      store.markHandled(paddedEvent)

      const persisted = JSON.parse(readFileSync(statePath, 'utf8'))
      expect(persisted.issues['acme/widget#42'].lastHandledStartTimestamp).toBe(
        '2026-04-01T09:00:00Z',
      )
      expect(store.hasHandled(makeLabelEvent({ timestamp: '2026-04-01T09:00:00Z' }))).toBe(true)
      expect(store.hasHandled(paddedEvent)).toBe(true)
    })
  })

  it('does not call invoke in dispatchEventIdempotently when markHandled throws', async () => {
    await withTempDir(async (dir) => {
      const statePath = path.join(dir, STATE_FILE_NAME)
      const store = createStateStore({ statePath })
      const invoke = vi.fn(async () => 'should-not-run')

      await expect(
        dispatchEventIdempotently(store, makeCommentEvent({ commentId: '   ' }), invoke),
      ).rejects.toThrow(StateStoreError)

      await expect(
        dispatchEventIdempotently(store, makeLabelEvent({ timestamp: '   ' }), invoke),
      ).rejects.toThrow(StateStoreError)

      expect(invoke).not.toHaveBeenCalled()
      expect(existsSync(statePath)).toBe(false)
    })
  })

  it('does not pollute Object.prototype when loading a state file with a "__proto__" key in issues', async () => {
    await withTempDir((dir) => {
      const statePath = path.join(dir, STATE_FILE_NAME)
      const craftedJson = `{
  "version": 1,
  "issues": {
    "__proto__": {
      "lastHandledCommentId": "999",
      "handledCommentIds": ["999"],
      "updatedAt": "2026-04-01T00:00:00Z",
      "polluted": true
    }
  }
}
`
      writeFileSync(statePath, craftedJson, 'utf8')

      const store = createStateStore({ statePath })

      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
      expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined()
      expect(store.getLastHandledCommentId('acme/widget', 42)).toBeNull()

      store.markHandled(makeCommentEvent({ commentId: '9001' }))
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
      expect(store.getLastHandledCommentId('acme/widget', 42)).toBe('9001')

      const persistedRaw = readFileSync(statePath, 'utf8')
      const parsed = JSON.parse(persistedRaw) as { issues: Record<string, unknown> }
      expect(Object.getPrototypeOf(parsed.issues)).toBe(Object.prototype)
      expect(Object.prototype.hasOwnProperty.call(parsed.issues, '__proto__')).toBe(true)
      expect(Object.prototype.hasOwnProperty.call(parsed.issues, 'acme/widget#42')).toBe(true)
    })
  })
})
