import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createFactoryRunner,
  FactoryRunnerError,
  type FactoryRunnerConfig,
} from '../src/factory-runner.js'
import { createFakeFactorySpawn } from './helpers/fake-factory-spawn.js'

function createFakeAgentEveRepo(rootDir: string): string {
  const agentEvePath = path.join(rootDir, 'agent-eve')
  mkdirSync(agentEvePath, { recursive: true })
  writeFileSync(
    path.join(agentEvePath, 'package.json'),
    JSON.stringify(
      {
        name: 'fake-agent-eve',
        private: true,
        scripts: {
          'df:local-run': 'tsx scripts/dark-factory-local-run.ts',
        },
      },
      null,
      2,
    ),
    'utf8',
  )
  return agentEvePath
}

describe('factory runner contract (fake factory spawn)', () => {
  let sandboxDir = ''
  let agentEvePath = ''
  let logsDir = ''
  let tempRootDir = ''

  beforeEach(() => {
    sandboxDir = mkdtempSync(path.join(os.tmpdir(), 'dfd-factory-contract-'))
    agentEvePath = createFakeAgentEveRepo(sandboxDir)
    logsDir = path.join(sandboxDir, 'logs')
    tempRootDir = path.join(sandboxDir, 'tmp')
    mkdirSync(logsDir, { recursive: true })
    mkdirSync(tempRootDir, { recursive: true })
  })

  afterEach(() => {
    if (sandboxDir) {
      rmSync(sandboxDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      })
      sandboxDir = ''
    }
  })

  it('invokes start mode with expected args, cwd, exit status, and redacted run log', async () => {
    const dynamicSecret = ['factory', 'contract', 'secret', '9a8b7c6d5e'].join('-')
    const fakeSpawn = createFakeFactorySpawn({
      exitCode: 0,
      stdout: [`Starting factory run with token=${dynamicSecret}\n`, 'Run finished cleanly.\n'],
      stderr: ['warning: non-fatal diagnostic\n'],
    })

    const config: FactoryRunnerConfig = {
      agentEvePath,
      factoryCommand: ['npm', 'run', 'df:local-run', '--'],
      allowRemoteStore: false,
    }

    const runner = createFactoryRunner({
      config,
      logsDir,
      tempRootDir,
      spawnImpl: fakeSpawn.spawn,
      secrets: [dynamicSecret],
    })

    const result = await runner.run({
      repo: 'acme/widget',
      issue: 42,
      mode: 'start',
    })

    expect(result).toMatchObject({
      status: 'completed',
      ok: true,
      exitCode: 0,
      signal: null,
      repo: 'acme/widget',
      issue: 42,
      mode: 'start',
    })

    expect(fakeSpawn.calls).toHaveLength(1)
    const call = fakeSpawn.calls[0]
    expect(call.cwd).toBe(agentEvePath)
    expect(call.args.slice(-4)).toEqual(['--repo', 'acme/widget', '--issue', '42'])
    expect(call.args).not.toContain('--resume')
    expect(call.args).not.toContain('--answer-file')
    expect(call.answerFilePath).toBeNull()
    expect(call.answerFileExistedDuringRun).toBe(false)
    expect(call.answerFileContentDuringRun).toBeNull()
    expect(call.answerFileModeDuringRun).toBeNull()

    expect(result.status).toBe('completed')
    if (result.status !== 'completed') {
      return
    }

    expect(existsSync(result.logPath)).toBe(true)
    const logContent = readFileSync(result.logPath, 'utf8')
    expect(logContent).not.toContain(dynamicSecret)
    expect(logContent).toContain('[REDACTED]')
    expect(logContent).toContain('Run finished cleanly.')
    expect(logContent).toContain('warning: non-fatal diagnostic')
    expect(logContent).toContain('exitCode: 0')
    expect(logContent).toContain('signal: null')
  })

  it('invokes resume mode with --answer-file, isolates replyBody, and cleans up temp dir', async () => {
    const replyBody = 'Please use PostgreSQL for the persistence layer.\nAvoid SQLite.\n'
    const fakeSpawn = createFakeFactorySpawn({
      exitCode: 0,
      stdout: ['Resuming factory run...\n'],
    })

    const config: FactoryRunnerConfig = {
      agentEvePath,
      factoryCommand: ['npm', 'run', 'df:local-run', '--'],
      allowRemoteStore: false,
    }

    const runner = createFactoryRunner({
      config,
      logsDir,
      tempRootDir,
      spawnImpl: fakeSpawn.spawn,
    })

    const result = await runner.run({
      repo: 'acme/widget',
      issue: 44,
      mode: 'resume',
      replyBody,
    })

    expect(result).toMatchObject({
      status: 'completed',
      ok: true,
      exitCode: 0,
      signal: null,
      repo: 'acme/widget',
      issue: 44,
      mode: 'resume',
    })

    expect(fakeSpawn.calls).toHaveLength(1)
    const call = fakeSpawn.calls[0]
    expect(call.cwd).toBe(agentEvePath)
    expect(call.answerFilePath).not.toBeNull()
    const answerFilePath = call.answerFilePath as string

    expect(call.args.slice(-7)).toEqual([
      '--repo',
      'acme/widget',
      '--issue',
      '44',
      '--resume',
      '--answer-file',
      answerFilePath,
    ])
    expect(call.answerFileExistedDuringRun).toBe(true)
    expect(call.answerFileContentDuringRun).toBe(replyBody)
    if (process.platform !== 'win32') {
      expect(call.answerFileModeDuringRun).toBe(0o600)
    } else {
      expect(call.answerFileModeDuringRun).toBeNull()
    }

    expect(call.args.join(' ')).not.toContain(replyBody)
    expect(call.args.join(' ')).not.toContain('PostgreSQL')

    if (result.status === 'completed') {
      const logContent = readFileSync(result.logPath, 'utf8')
      expect(logContent).not.toContain(replyBody)
      expect(logContent).not.toContain('PostgreSQL')
    }

    expect(existsSync(answerFilePath)).toBe(false)
    expect(existsSync(path.dirname(answerFilePath))).toBe(false)
  })

  it('forwards optional --workspace-root and --allow-remote-store config flags', async () => {
    const fakeSpawn = createFakeFactorySpawn({ exitCode: 0 })
    const workspaceRoot = path.join(sandboxDir, 'workspaces')

    const config: FactoryRunnerConfig = {
      agentEvePath,
      factoryCommand: ['npm', 'run', 'df:local-run', '--'],
      workspaceRoot,
      allowRemoteStore: true,
    }

    const runner = createFactoryRunner({
      config,
      logsDir,
      tempRootDir,
      spawnImpl: fakeSpawn.spawn,
    })

    const result = await runner.run({
      repo: 'acme/widget',
      issue: 45,
      mode: 'start',
    })

    expect(result).toMatchObject({
      status: 'completed',
      ok: true,
      exitCode: 0,
      signal: null,
    })

    expect(fakeSpawn.calls).toHaveLength(1)
    expect(fakeSpawn.calls[0].args.slice(-7)).toEqual([
      '--repo',
      'acme/widget',
      '--issue',
      '45',
      '--workspace-root',
      workspaceRoot,
      '--allow-remote-store',
    ])
  })

  it.each([
    { label: 'exit code 1', step: { exitCode: 1 }, expectedExitCode: 1, expectedSignal: null },
    { label: 'exit code 42', step: { exitCode: 42 }, expectedExitCode: 42, expectedSignal: null },
    {
      label: 'SIGTERM signal',
      step: { signal: 'SIGTERM' as const },
      expectedExitCode: null,
      expectedSignal: 'SIGTERM' as const,
    },
  ])(
    'handles $label, logs outcome, and still cleans up answer file and temp dir',
    async ({ step, expectedExitCode, expectedSignal }) => {
      const fakeSpawn = createFakeFactorySpawn()
      fakeSpawn.enqueue({
        ...step,
        stderr: ['factory terminated abnormally\n'],
      })

      const config: FactoryRunnerConfig = {
        agentEvePath,
        factoryCommand: ['npm', 'run', 'df:local-run', '--'],
        allowRemoteStore: false,
      }

      const runner = createFactoryRunner({
        config,
        logsDir,
        tempRootDir,
        spawnImpl: fakeSpawn.spawn,
      })

      const result = await runner.run({
        repo: 'acme/widget',
        issue: 46,
        mode: 'resume',
        replyBody: 'Proceed with option B.',
      })

      expect(result).toMatchObject({
        status: 'completed',
        ok: false,
        exitCode: expectedExitCode,
        signal: expectedSignal,
        repo: 'acme/widget',
        issue: 46,
        mode: 'resume',
      })

      expect(fakeSpawn.calls).toHaveLength(1)
      const call = fakeSpawn.calls[0]
      expect(call.answerFilePath).not.toBeNull()
      const answerFilePath = call.answerFilePath as string
      expect(call.answerFileExistedDuringRun).toBe(true)
      expect(existsSync(answerFilePath)).toBe(false)
      expect(existsSync(path.dirname(answerFilePath))).toBe(false)

      if (result.status === 'completed') {
        const logContent = readFileSync(result.logPath, 'utf8')
        expect(logContent).toContain(
          `exitCode: ${expectedExitCode === null ? 'null' : String(expectedExitCode)}`,
        )
        expect(logContent).toContain(`signal: ${expectedSignal ?? 'null'}`)
      }
    },
  )

  it('rejects with FactoryRunnerError on spawn error and still cleans up answer file and temp dir', async () => {
    const fakeSpawn = createFakeFactorySpawn()
    fakeSpawn.enqueue({
      spawnError: new Error('spawn ENOENT'),
      delayMs: 5,
    })

    const config: FactoryRunnerConfig = {
      agentEvePath,
      factoryCommand: ['npm', 'run', 'df:local-run', '--'],
      allowRemoteStore: false,
    }

    const runner = createFactoryRunner({
      config,
      logsDir,
      tempRootDir,
      spawnImpl: fakeSpawn.spawn,
    })

    await expect(
      runner.run({
        repo: 'acme/widget',
        issue: 47,
        mode: 'resume',
        replyBody: 'Answer that must be deleted on spawn error.',
      }),
    ).rejects.toThrow(FactoryRunnerError)

    expect(fakeSpawn.calls).toHaveLength(1)
    const call = fakeSpawn.calls[0]
    expect(call.answerFilePath).not.toBeNull()
    const answerFilePath = call.answerFilePath as string
    expect(call.answerFileExistedDuringRun).toBe(true)
    expect(existsSync(answerFilePath)).toBe(false)
    expect(existsSync(path.dirname(answerFilePath))).toBe(false)
  })
})
