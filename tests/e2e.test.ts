import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFactoryRunner } from '../src/factory-runner.js'
import { createGitHubSource } from '../src/github-source.js'
import { createSafeLogger, REDACTED } from '../src/logger.js'
import {
  createNotificationDispatcher,
  type FactoryNotification,
  type NotificationDispatcher,
} from '../src/notifications.js'
import { createStateStore, type StateStore } from '../src/state-store.js'
import { createWatcher, type Watcher } from '../src/watcher.js'
import { createFakeFactorySpawn, type FakeFactorySpawn } from './helpers/fake-factory-spawn.js'
import {
  createFakeGitHubServer,
  loadGitHubFixture,
  type FakeGitHubServer,
} from './helpers/fake-github-server.js'

const TEST_REPO = 'acme/widget'
const TEST_TOKEN = 'e2e-test-auth-token-value-987654321'

interface ShownNotification {
  notification: FactoryNotification
  onClick: () => void
}

async function waitForIdleRuns(watcher: Watcher, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (watcher.getStatus().activeRuns > 0) {
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for activeRuns to reach 0 (still ${watcher.getStatus().activeRuns}).`,
      )
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10)
    })
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('end-to-end desktop workflow', () => {
  const tempDirs: string[] = []
  const watchers: Watcher[] = []
  let server: FakeGitHubServer | undefined
  let rootDir = ''
  let agentEvePath = ''
  let logsDir = ''
  let tempRootDir = ''
  let statePath = ''

  function createHarness(fakeSpawn: FakeFactorySpawn = createFakeFactorySpawn()): {
    fakeSpawn: FakeFactorySpawn
    store: StateStore
    watcher: Watcher
    dispatcher: NotificationDispatcher
    shown: ShownNotification[]
    openExternal: ReturnType<typeof vi.fn<(url: string) => void>>
    infoLogs: string[]
    errorLogs: string[]
  } {
    if (!server) {
      throw new Error('Fake GitHub server was not initialized.')
    }

    const infoLogs: string[] = []
    const errorLogs: string[] = []
    const logger = createSafeLogger({
      writeInfo: (line) => infoLogs.push(line),
      writeError: (line) => errorLogs.push(line),
      secrets: [TEST_TOKEN],
    })

    const source = createGitHubSource({
      apiBaseUrl: server.url,
      token: TEST_TOKEN,
    })

    const store = createStateStore({ statePath, logger })

    const runner = createFactoryRunner({
      config: {
        agentEvePath,
        factoryCommand: ['npm', 'run', 'df:local-run', '--'],
      },
      logsDir,
      tempRootDir,
      spawnImpl: fakeSpawn.spawn,
      secrets: [TEST_TOKEN],
    })

    const watcher = createWatcher({
      source,
      store,
      runner,
      repos: [TEST_REPO],
      pollIntervalMs: 30_000,
      logger,
      secrets: [TEST_TOKEN],
    })
    watchers.push(watcher)

    const shown: ShownNotification[] = []
    const openExternal = vi.fn<(url: string) => void>()
    const dispatcher = createNotificationDispatcher({
      showNotification: (notification, onClick) => {
        shown.push({ notification, onClick })
      },
      openExternal,
      logger,
    })

    watcher.onNotification((notification) => {
      dispatcher.notify(notification)
    })

    return {
      fakeSpawn,
      store,
      watcher,
      dispatcher,
      shown,
      openExternal,
      infoLogs,
      errorLogs,
    }
  }

  beforeEach(async () => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), 'dfd-e2e-'))
    tempDirs.push(rootDir)

    agentEvePath = path.join(rootDir, 'agent-eve')
    logsDir = path.join(rootDir, 'logs')
    tempRootDir = path.join(rootDir, 'tmp')
    statePath = path.join(rootDir, 'state', 'dark-factory-desktop.state.json')

    mkdirSync(agentEvePath, { recursive: true })
    mkdirSync(logsDir, { recursive: true })
    mkdirSync(tempRootDir, { recursive: true })
    writeFileSync(
      path.join(agentEvePath, 'package.json'),
      JSON.stringify({
        name: 'agent-eve',
        scripts: { 'df:local-run': 'node index.js' },
      }),
      'utf8',
    )

    server = await createFakeGitHubServer()
  })

  afterEach(async () => {
    for (const watcher of watchers.splice(0)) {
      watcher.stop()
    }

    if (server) {
      await server.close()
      server = undefined
    }

    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('launches factory start on labelled issue, redacts run log, persists state, and emits clickable plan-ready notification', async () => {
    server!.setIssues(TEST_REPO, loadGitHubFixture<unknown[]>('issues-labelled.json'))

    const { fakeSpawn, watcher, shown, openExternal } = createHarness()
    fakeSpawn.enqueue({
      stdout: [
        'Posting plan...\n',
        '<!-- dark-factory:plan -->\n',
        `Leaked token: ${TEST_TOKEN}\n`,
      ],
      exitCode: 0,
    })

    await watcher.pollNow()
    await waitForIdleRuns(watcher)

    expect(fakeSpawn.calls).toHaveLength(1)
    expect(fakeSpawn.calls[0].args.slice(-4)).toEqual(['--repo', TEST_REPO, '--issue', '42'])
    expect(fakeSpawn.calls[0].args).not.toContain('--resume')
    expect(fakeSpawn.calls[0].args).not.toContain('--answer-file')

    const issueLogsDir = path.join(logsDir, 'acme', 'widget')
    const logFiles = readdirSync(issueLogsDir).filter((file) => file.endsWith('.log'))
    expect(logFiles).toHaveLength(1)

    const logContent = readFileSync(path.join(issueLogsDir, logFiles[0]), 'utf8')
    expect(logContent).not.toContain(TEST_TOKEN)
    expect(logContent).toContain(`Leaked token: ${REDACTED}`)

    expect(existsSync(statePath)).toBe(true)

    const planReady = shown.find(
      (entry) =>
        entry.notification.kind === 'plan-ready' &&
        entry.notification.repo === TEST_REPO &&
        entry.notification.issue === 42,
    )
    expect(planReady).toBeDefined()
    expect(planReady?.notification.url).toBe('https://github.com/acme/widget/issues/42')

    planReady?.onClick()
    await flushMicrotasks()
    expect(openExternal).toHaveBeenCalledWith('https://github.com/acme/widget/issues/42')
  })

  it('resumes factory with --answer-file for human reply while filtering bot/Eve/plan comments and cleaning up temp files', async () => {
    server!.setIssues(TEST_REPO, loadGitHubFixture<unknown[]>('issues-parked.json'))
    server!.setComments(TEST_REPO, loadGitHubFixture<unknown[]>('comments-human-and-bot.json'))

    const { fakeSpawn, store, watcher, shown } = createHarness()
    fakeSpawn.enqueue({
      stdout: ['Resuming run cleanly.\n'],
      exitCode: 0,
    })

    await watcher.pollNow()
    await waitForIdleRuns(watcher)

    expect(fakeSpawn.calls).toHaveLength(1)
    const call = fakeSpawn.calls[0]
    expect(call.answerFilePath).toBeTruthy()
    expect(call.args.slice(-7)).toEqual([
      '--repo',
      TEST_REPO,
      '--issue',
      '44',
      '--resume',
      '--answer-file',
      call.answerFilePath,
    ])
    expect(call.answerFileExistedDuringRun).toBe(true)
    expect(call.answerFileContentDuringRun).toBe('Approved — please proceed with the plan.')

    expect(existsSync(call.answerFilePath!)).toBe(false)
    expect(existsSync(path.dirname(call.answerFilePath!))).toBe(false)

    expect(store.getLastHandledCommentId(TEST_REPO, 44)).toBe('9001')

    const kinds = shown.map((entry) => entry.notification.kind)
    expect(kinds).toContain('question')
    expect(kinds).toContain('plan-ready')
    expect(kinds).toContain('done')

    const questionNotification = shown.find((entry) => entry.notification.kind === 'question')
    const planNotification = shown.find((entry) => entry.notification.kind === 'plan-ready')
    const doneNotification = shown.find((entry) => entry.notification.kind === 'done')

    expect(questionNotification?.notification.dedupeKey).toContain('9004')
    expect(planNotification?.notification.dedupeKey).toContain('9005')
    expect(doneNotification?.notification.issue).toBe(44)
  })

  it('prevents duplicate factory launches across full restart using persisted state', async () => {
    server!.setIssues(TEST_REPO, loadGitHubFixture<unknown[]>('issues-parked.json'))
    server!.setComments(TEST_REPO, loadGitHubFixture<unknown[]>('comments-human-and-bot.json'))

    const fakeSpawn = createFakeFactorySpawn({
      stdout: ['Resuming run cleanly.\n'],
      exitCode: 0,
    })

    const first = createHarness(fakeSpawn)
    await first.watcher.pollNow()
    await waitForIdleRuns(first.watcher)
    expect(fakeSpawn.calls).toHaveLength(1)
    first.watcher.stop()

    const second = createHarness(fakeSpawn)
    await second.watcher.pollNow()
    await waitForIdleRuns(second.watcher)

    expect(fakeSpawn.calls).toHaveLength(1)
    expect(second.store.getLastHandledCommentId(TEST_REPO, 44)).toBe('9001')
  })

  it('handles 429 rate-limit and 500 server-error responses and recovers on the next healthy poll', async () => {
    server!.setIssues(TEST_REPO, loadGitHubFixture<unknown[]>('issues-labelled.json'))

    const { fakeSpawn, watcher } = createHarness()
    fakeSpawn.setDefaultStep({
      stdout: ['Factory started cleanly.\n'],
      exitCode: 0,
    })

    server!.queueError('/repos/acme/widget/issues', {
      status: 429,
      body: loadGitHubFixture('rate-limit-429.json'),
      headers: { 'Retry-After': '30' },
    })

    await watcher.pollNow()
    const rateLimitedStatus = watcher.getStatus()
    expect(rateLimitedStatus.state).toBe('rate-limited')
    expect(rateLimitedStatus.rateLimit.limited).toBe(true)
    expect(rateLimitedStatus.rateLimit.retryAfterMs).toBe(30_000)
    expect(fakeSpawn.calls).toHaveLength(0)

    server!.queueError('/repos/acme/widget/issues', {
      status: 500,
      body: loadGitHubFixture('server-error-500.json'),
    })

    await watcher.pollNow()
    const backingOffStatus = watcher.getStatus()
    expect(backingOffStatus.state).toBe('backing-off')
    expect(backingOffStatus.consecutiveErrors).toBe(1)
    expect(backingOffStatus.lastError).toContain('500')
    expect(fakeSpawn.calls).toHaveLength(0)

    await watcher.pollNow()
    await waitForIdleRuns(watcher)

    const recoveredStatus = watcher.getStatus()
    expect(recoveredStatus.state).toBe('running')
    expect(recoveredStatus.consecutiveErrors).toBe(0)
    expect(recoveredStatus.lastError).toBeNull()
    expect(recoveredStatus.rateLimit.limited).toBe(false)
    expect(fakeSpawn.calls).toHaveLength(1)
    expect(fakeSpawn.calls[0].args.slice(-4)).toEqual(['--repo', TEST_REPO, '--issue', '42'])
  })

  it('emits a clickable run-blocked notification when manual runNowForIssue exits non-zero', async () => {
    const { fakeSpawn, watcher, shown, openExternal } = createHarness()
    fakeSpawn.enqueue({
      stderr: ['Runner exited with failure.\n'],
      exitCode: 1,
    })

    const result = await watcher.runNowForIssue({
      repo: TEST_REPO,
      issue: 99,
      mode: 'start',
    })

    expect(result.status).toBe('completed')
    if (result.status !== 'completed') {
      throw new Error('Expected completed run result.')
    }
    expect(result.ok).toBe(false)
    expect(result.exitCode).toBe(1)

    expect(fakeSpawn.calls).toHaveLength(1)
    expect(fakeSpawn.calls[0].args.slice(-4)).toEqual(['--repo', TEST_REPO, '--issue', '99'])

    const blocked = shown.find(
      (entry) =>
        entry.notification.kind === 'run-blocked' &&
        entry.notification.repo === TEST_REPO &&
        entry.notification.issue === 99,
    )
    expect(blocked).toBeDefined()
    expect(blocked?.notification.url).toBe('https://github.com/acme/widget/issues/99')

    blocked?.onClick()
    await flushMicrotasks()
    expect(openExternal).toHaveBeenCalledWith('https://github.com/acme/widget/issues/99')
  })
})
