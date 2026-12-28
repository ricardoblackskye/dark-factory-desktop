import { EventEmitter } from 'node:events'
import type { ChildProcess, spawn as nodeSpawn } from 'node:child_process'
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
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
  buildFactoryArgs,
  buildRunLogPath,
  createFactoryRunner,
  FactoryRunnerError,
  formatLogTimestamp,
  resolveSpawnCommand,
  validateAgentEvePath,
  validateRunRequest,
  type FactoryRunMode,
} from '../src/factory-runner.js'

function withTempDir(prefix: string, fn: (tempDir: string) => void): void {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), prefix))
  try {
    fn(tempDir)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

describe('FactoryRunnerError', () => {
  it('sets name to FactoryRunnerError and preserves message', () => {
    const error = new FactoryRunnerError('something went wrong')
    expect(error).toBeInstanceOf(Error)
    expect(error).toBeInstanceOf(FactoryRunnerError)
    expect(error.name).toBe('FactoryRunnerError')
    expect(error.message).toBe('something went wrong')
  })
})

describe('validateRunRequest', () => {
  it('validates and normalizes a start request', () => {
    const result = validateRunRequest({
      repo: '  owner-1/repo.one  ',
      issue: 42,
      mode: 'start',
      workspaceRoot: '  /tmp/workspaces  ',
      allowRemoteStore: true,
    })

    expect(result).toEqual({
      repo: 'owner-1/repo.one',
      issue: 42,
      mode: 'start',
      workspaceRoot: '/tmp/workspaces',
      allowRemoteStore: true,
    })
  })

  it('defaults allowRemoteStore to false and omits optional workspaceRoot and replyBody when absent', () => {
    const result = validateRunRequest({
      repo: 'acme/widget',
      issue: 1,
      mode: 'start',
    })

    expect(result).toEqual({
      repo: 'acme/widget',
      issue: 1,
      mode: 'start',
      allowRemoteStore: false,
    })
    expect('workspaceRoot' in result).toBe(false)
    expect('replyBody' in result).toBe(false)
  })

  it('validates a resume request and preserves replyBody verbatim without trimming', () => {
    const verbatimReply = '  Here is my answer.\n\n  Indented line.  \n'
    const result = validateRunRequest({
      repo: '  acme/widget  ',
      issue: 7,
      mode: 'resume',
      replyBody: verbatimReply,
    })

    expect(result).toEqual({
      repo: 'acme/widget',
      issue: 7,
      mode: 'resume',
      replyBody: verbatimReply,
      allowRemoteStore: false,
    })
  })

  it.each(['', '   ', 'no-slash', 'a/b/c', '/repo', 'owner/', '../evil', 'owner/..', './a', 'a/.'])(
    'rejects invalid repo "%s"',
    (badRepo) => {
      expect(() =>
        validateRunRequest({
          repo: badRepo,
          issue: 1,
          mode: 'start',
        }),
      ).toThrow(FactoryRunnerError)
    },
  )

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid issue number %s',
    (badIssue) => {
      expect(() =>
        validateRunRequest({
          repo: 'acme/widget',
          issue: badIssue,
          mode: 'start',
        }),
      ).toThrow(FactoryRunnerError)
    },
  )

  it('rejects invalid run mode', () => {
    expect(() =>
      validateRunRequest({
        repo: 'acme/widget',
        issue: 1,
        mode: 'invalid' as FactoryRunMode,
      }),
    ).toThrow(FactoryRunnerError)
  })

  it('rejects replyBody when mode is start', () => {
    expect(() =>
      validateRunRequest({
        repo: 'acme/widget',
        issue: 5,
        mode: 'start',
        replyBody: 'not allowed on start',
      }),
    ).toThrow(new FactoryRunnerError('replyBody is only valid for resume runs.'))
  })

  it.each(['', '   '])('rejects empty or whitespace workspaceRoot "%s"', (badWorkspaceRoot) => {
    expect(() =>
      validateRunRequest({
        repo: 'acme/widget',
        issue: 5,
        mode: 'start',
        workspaceRoot: badWorkspaceRoot,
      }),
    ).toThrow(FactoryRunnerError)
  })
})

describe('validateAgentEvePath', () => {
  const defaultCommand = ['npm', 'run', 'df:local-run', '--']

  it('accepts a valid agent-eve directory with scripts["df:local-run"]', () => {
    withTempDir('dfd-agent-eve-valid-', (tempDir) => {
      writeFileSync(
        path.join(tempDir, 'package.json'),
        JSON.stringify({
          name: 'agent-eve',
          scripts: { 'df:local-run': 'tsx src/local-run.ts' },
        }),
        'utf8',
      )

      expect(() => validateAgentEvePath(`  ${tempDir}  `, defaultCommand)).not.toThrow()
    })
  })

  it.each(['', '   '])('rejects empty or whitespace agentEvePath "%s"', (badPath) => {
    expect(() => validateAgentEvePath(badPath, defaultCommand)).toThrow(FactoryRunnerError)
  })

  it('rejects a missing path with ENOENT message', () => {
    withTempDir('dfd-agent-eve-missing-', (tempDir) => {
      const missingPath = path.join(tempDir, 'does-not-exist')
      expect(() => validateAgentEvePath(missingPath, defaultCommand)).toThrow(
        new FactoryRunnerError(`agentEvePath "${missingPath}" does not exist`),
      )
    })
  })

  it('rejects a file path instead of a directory', () => {
    withTempDir('dfd-agent-eve-file-', (tempDir) => {
      const filePath = path.join(tempDir, 'not-a-dir.txt')
      writeFileSync(filePath, 'hello', 'utf8')

      expect(() => validateAgentEvePath(filePath, defaultCommand)).toThrow(
        new FactoryRunnerError(`agentEvePath "${filePath}" is not a directory`),
      )
    })
  })

  it('wraps non-ENOENT filesystem errors in FactoryRunnerError', () => {
    expect(() => validateAgentEvePath('invalid\0path', defaultCommand)).toThrow(FactoryRunnerError)
    expect(() => validateAgentEvePath('invalid\0path', defaultCommand)).toThrow(
      /Failed to inspect agentEvePath/,
    )
  })

  it('rejects a directory missing package.json when factoryCommand includes df:local-run', () => {
    withTempDir('dfd-agent-eve-no-pkg-', (tempDir) => {
      expect(() => validateAgentEvePath(tempDir, defaultCommand)).toThrow(
        new FactoryRunnerError(
          `"${tempDir}" does not look like an agent-eve checkout (missing package.json or "df:local-run" script)`,
        ),
      )
    })
  })

  it('rejects invalid JSON package.json when factoryCommand includes df:local-run', () => {
    withTempDir('dfd-agent-eve-bad-json-', (tempDir) => {
      writeFileSync(path.join(tempDir, 'package.json'), '{ invalid json', 'utf8')

      expect(() => validateAgentEvePath(tempDir, defaultCommand)).toThrow(
        new FactoryRunnerError(
          `"${tempDir}" does not look like an agent-eve checkout (missing package.json or "df:local-run" script)`,
        ),
      )
    })
  })

  it('rejects package.json that is not a JSON object', () => {
    withTempDir('dfd-agent-eve-array-pkg-', (tempDir) => {
      writeFileSync(path.join(tempDir, 'package.json'), '[]', 'utf8')

      expect(() => validateAgentEvePath(tempDir, defaultCommand)).toThrow(
        new FactoryRunnerError(
          `"${tempDir}" does not look like an agent-eve checkout (missing package.json or "df:local-run" script)`,
        ),
      )
    })
  })

  it('rejects package.json missing non-empty scripts["df:local-run"]', () => {
    withTempDir('dfd-agent-eve-no-script-', (tempDir) => {
      writeFileSync(path.join(tempDir, 'package.json'), JSON.stringify({ name: 'other' }), 'utf8')

      expect(() => validateAgentEvePath(tempDir, defaultCommand)).toThrow(
        new FactoryRunnerError(
          `"${tempDir}" does not look like an agent-eve checkout (missing package.json or "df:local-run" script)`,
        ),
      )

      writeFileSync(
        path.join(tempDir, 'package.json'),
        JSON.stringify({ name: 'other', scripts: { test: 'vitest' } }),
        'utf8',
      )

      expect(() => validateAgentEvePath(tempDir, defaultCommand)).toThrow(
        new FactoryRunnerError(
          `"${tempDir}" does not look like an agent-eve checkout (missing package.json or "df:local-run" script)`,
        ),
      )

      writeFileSync(
        path.join(tempDir, 'package.json'),
        JSON.stringify({ name: 'other', scripts: { 'df:local-run': '   ' } }),
        'utf8',
      )

      expect(() => validateAgentEvePath(tempDir, defaultCommand)).toThrow(
        new FactoryRunnerError(
          `"${tempDir}" does not look like an agent-eve checkout (missing package.json or "df:local-run" script)`,
        ),
      )
    })
  })

  it('accepts any existing directory when factoryCommand does not include df:local-run', () => {
    withTempDir('dfd-agent-eve-custom-', (tempDir) => {
      expect(() => validateAgentEvePath(tempDir, ['node', 'custom-runner.mjs'])).not.toThrow()
    })
  })
})

describe('buildFactoryArgs', () => {
  const defaultCommand = ['npm', 'run', 'df:local-run', '--']

  it('builds exact args for a basic start request', () => {
    const args = buildFactoryArgs(defaultCommand, {
      repo: '  acme/widget  ',
      issue: 12,
      mode: 'start',
    })

    expect(args).toEqual(['run', 'df:local-run', '--', '--repo', 'acme/widget', '--issue', '12'])
  })

  it('builds exact args for start with workspaceRoot and allowRemoteStore', () => {
    const args = buildFactoryArgs(defaultCommand, {
      repo: 'acme/widget',
      issue: 12,
      mode: 'start',
      workspaceRoot: '  /srv/workspaces  ',
      allowRemoteStore: true,
    })

    expect(args).toEqual([
      'run',
      'df:local-run',
      '--',
      '--repo',
      'acme/widget',
      '--issue',
      '12',
      '--workspace-root',
      '/srv/workspaces',
      '--allow-remote-store',
    ])
  })

  it('builds exact args for resume without answerFilePath and never includes replyBody', () => {
    const secretReply = 'SUPER_SENSITIVE_REPLY_CONTENT'
    const args = buildFactoryArgs(defaultCommand, {
      repo: 'acme/widget',
      issue: 15,
      mode: 'resume',
      replyBody: secretReply,
    })

    expect(args).toEqual([
      'run',
      'df:local-run',
      '--',
      '--repo',
      'acme/widget',
      '--issue',
      '15',
      '--resume',
    ])
    expect(args.join(' ')).not.toContain(secretReply)
  })

  it('builds exact args for resume with answerFilePath and never includes replyBody', () => {
    const secretReply = 'DO_NOT_PASS_ON_CLI'
    const args = buildFactoryArgs(
      defaultCommand,
      {
        repo: 'acme/widget',
        issue: 15,
        mode: 'resume',
        replyBody: secretReply,
      },
      '  /tmp/answer-15.txt  ',
    )

    expect(args).toEqual([
      'run',
      'df:local-run',
      '--',
      '--repo',
      'acme/widget',
      '--issue',
      '15',
      '--resume',
      '--answer-file',
      '/tmp/answer-15.txt',
    ])
    expect(args.join(' ')).not.toContain(secretReply)
  })

  it('rejects empty factoryCommand or empty element in factoryCommand', () => {
    expect(() =>
      buildFactoryArgs([], {
        repo: 'acme/widget',
        issue: 1,
        mode: 'start',
      }),
    ).toThrow(FactoryRunnerError)

    expect(() =>
      buildFactoryArgs(['npm', '   '], {
        repo: 'acme/widget',
        issue: 1,
        mode: 'start',
      }),
    ).toThrow(FactoryRunnerError)
  })

  it('rejects answerFilePath on start mode or empty answerFilePath on resume mode', () => {
    expect(() =>
      buildFactoryArgs(
        defaultCommand,
        {
          repo: 'acme/widget',
          issue: 1,
          mode: 'start',
        },
        '/tmp/answer.txt',
      ),
    ).toThrow(FactoryRunnerError)

    expect(() =>
      buildFactoryArgs(
        defaultCommand,
        {
          repo: 'acme/widget',
          issue: 1,
          mode: 'resume',
        },
        '   ',
      ),
    ).toThrow(FactoryRunnerError)
  })
})

describe('resolveSpawnCommand', () => {
  it('resolves win32 npm via npm_execpath when it is a JS file that exists', () => {
    const npmExecPath = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js'
    const resolved = resolveSpawnCommand(['npm', 'run', 'df:local-run', '--'], {
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      env: { npm_execpath: `  ${npmExecPath}  ` },
      fileExists: (filePath) => filePath === npmExecPath,
    })

    expect(resolved).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe',
      prefixArgs: [npmExecPath, 'run', 'df:local-run', '--'],
    })
  })

  it('resolves win32 npm.cmd via sibling npm-cli.js next to execPath when npm_execpath is unavailable', () => {
    const siblingNpmCli = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js'
    const resolved = resolveSpawnCommand(['NPM.CMD', 'run', 'df:local-run', '--'], {
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      env: { npm_execpath: 'C:\\tools\\npm.cmd' },
      fileExists: (filePath) => filePath === siblingNpmCli,
    })

    expect(resolved).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe',
      prefixArgs: [siblingNpmCli, 'run', 'df:local-run', '--'],
    })
  })

  it('falls back to original command on win32 when neither npm_execpath nor sibling npm-cli.js exists', () => {
    const resolved = resolveSpawnCommand(['npm', 'run', 'df:local-run', '--'], {
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      env: {},
      fileExists: () => false,
    })

    expect(resolved).toEqual({
      command: 'npm',
      prefixArgs: ['run', 'df:local-run', '--'],
    })
  })

  it('keeps original npm command on linux', () => {
    const resolved = resolveSpawnCommand(['npm', 'run', 'df:local-run', '--'], {
      platform: 'linux',
      execPath: '/usr/bin/node',
      env: { npm_execpath: '/usr/lib/node_modules/npm/bin/npm-cli.js' },
      fileExists: () => true,
    })

    expect(resolved).toEqual({
      command: 'npm',
      prefixArgs: ['run', 'df:local-run', '--'],
    })
  })

  it('keeps custom executable unchanged on win32', () => {
    const resolved = resolveSpawnCommand(['node', 'runner.mjs', '--flag'], {
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      env: {},
      fileExists: () => true,
    })

    expect(resolved).toEqual({
      command: 'node',
      prefixArgs: ['runner.mjs', '--flag'],
    })
  })

  it('works with default options for a custom executable', () => {
    const resolved = resolveSpawnCommand(['node', 'runner.mjs'])
    expect(resolved).toEqual({
      command: 'node',
      prefixArgs: ['runner.mjs'],
    })
  })

  it('rejects empty factoryCommand or empty first element', () => {
    expect(() => resolveSpawnCommand([])).toThrow(FactoryRunnerError)
    expect(() => resolveSpawnCommand(['   ', 'run'])).toThrow(FactoryRunnerError)
  })

  it('resolves win32 npm under Electron via node.exe on PATH and npm_execpath without ELECTRON_RUN_AS_NODE', () => {
    const nodeExe = 'C:\\Program Files\\nodejs\\node.exe'
    const npmExecPath = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js'
    const resolved = resolveSpawnCommand(['npm', 'run', 'df:local-run', '--'], {
      platform: 'win32',
      isElectron: true,
      execPath: 'C:\\App\\electron.exe',
      env: {
        PATH: ' ; "C:\\Program Files\\nodejs" ; C:\\Windows\\System32 ',
        npm_execpath: npmExecPath,
      },
      fileExists: (filePath) => filePath === nodeExe || filePath === npmExecPath,
    })

    expect(resolved).toEqual({
      command: nodeExe,
      prefixArgs: [npmExecPath, 'run', 'df:local-run', '--'],
    })
    expect(resolved.env).toBeUndefined()
  })

  it('resolves win32 npm under Electron via node.exe on PATH and sibling npm-cli.js when npm_execpath is absent', () => {
    const nodeExe = 'C:\\Program Files\\nodejs\\node.exe'
    const siblingNpmCli = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js'
    const resolved = resolveSpawnCommand(['npm', 'run', 'df:local-run', '--'], {
      platform: 'win32',
      isElectron: true,
      execPath: 'C:\\App\\electron.exe',
      env: {
        Path: 'C:\\Program Files\\nodejs',
      },
      fileExists: (filePath) => filePath === nodeExe || filePath === siblingNpmCli,
    })

    expect(resolved).toEqual({
      command: nodeExe,
      prefixArgs: [siblingNpmCli, 'run', 'df:local-run', '--'],
    })
    expect(resolved.env).toBeUndefined()
  })

  it('falls back to execPath + npm_execpath with ELECTRON_RUN_AS_NODE=1 on win32 Electron when node.exe is not on PATH', () => {
    const npmExecPath = 'C:\\tools\\npm\\bin\\npm-cli.js'
    const resolved = resolveSpawnCommand(['npm', 'run', 'df:local-run', '--'], {
      platform: 'win32',
      isElectron: true,
      execPath: 'C:\\App\\electron.exe',
      env: {
        PATH: 'C:\\Windows\\System32',
        npm_execpath: npmExecPath,
      },
      fileExists: (filePath) => filePath === npmExecPath,
    })

    expect(resolved).toEqual({
      command: 'C:\\App\\electron.exe',
      prefixArgs: [npmExecPath, 'run', 'df:local-run', '--'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    })
  })
})

describe('formatLogTimestamp and buildRunLogPath', () => {
  it('formats a filename-safe UTC timestamp with no colons or dots', () => {
    const date = new Date('2026-12-21T21:32:14.000Z')
    const formatted = formatLogTimestamp(date)

    expect(formatted).toBe('2026-12-21T21-32-14-000Z')
    expect(formatted).not.toContain(':')
    expect(formatted).not.toContain('.')
  })

  it('builds logs/<owner>/<repo>/<issue>-<timestamp>.log', () => {
    const date = new Date('2026-12-21T21:32:14.123Z')
    const logPath = buildRunLogPath('/var/logs', '  acme/widget  ', 42, date)

    expect(logPath).toBe(
      path.join('/var/logs', 'acme', 'widget', '42-2026-12-21T21-32-14-123Z.log'),
    )
  })

  it('defaults now to current time when omitted', () => {
    const logPath = buildRunLogPath('/var/logs', 'acme/widget', 7)
    expect(logPath).toMatch(
      new RegExp(
        `acme[\\\\/]widget[\\\\/]7-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z\\.log$`,
      ),
    )
  })

  it('rejects traversal repo and invalid issue numbers', () => {
    expect(() => buildRunLogPath('/var/logs', '../x', 1)).toThrow(FactoryRunnerError)
    expect(() => buildRunLogPath('/var/logs', 'owner/..', 1)).toThrow(FactoryRunnerError)
    expect(() => buildRunLogPath('/var/logs', 'acme/widget', 0)).toThrow(FactoryRunnerError)
    expect(() => buildRunLogPath('/var/logs', 'acme/widget', -5)).toThrow(FactoryRunnerError)
  })
})

interface FakeRunnerSpec {
  reportPath?: string
  countPath?: string
  exitCode?: number
  delayMs?: number
  stdoutLines?: string[]
  stderrLines?: string[]
}

interface FakeRunnerReport {
  args: string[]
  cwd: string
  answerFilePath?: string
  answerContent?: string
  answerMode?: number
}

function writeFakeRunnerScript(dir: string, spec: FakeRunnerSpec = {}): string {
  const scriptPath = path.join(dir, 'fake-runner.mjs')
  const script = `
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs'

const spec = ${JSON.stringify(spec)}
const args = process.argv.slice(2)
const report = {
  args,
  cwd: process.cwd(),
}

const answerFlagIndex = args.indexOf('--answer-file')
if (answerFlagIndex !== -1 && args[answerFlagIndex + 1]) {
  const answerPath = args[answerFlagIndex + 1]
  report.answerFilePath = answerPath
  report.answerContent = readFileSync(answerPath, 'utf8')
  if (process.platform !== 'win32') {
    report.answerMode = statSync(answerPath).mode & 0o777
  }
}

if (spec.countPath) {
  appendFileSync(spec.countPath, 'run\\n', 'utf8')
}

for (const line of spec.stdoutLines ?? []) {
  process.stdout.write(line + '\\n')
}
for (const line of spec.stderrLines ?? []) {
  process.stderr.write(line + '\\n')
}

const finish = () => {
  if (spec.reportPath) {
    writeFileSync(spec.reportPath, JSON.stringify(report), 'utf8')
  }
  process.exit(spec.exitCode ?? 0)
}

if (spec.delayMs && spec.delayMs > 0) {
  setTimeout(finish, spec.delayMs)
} else {
  finish()
}
`
  writeFileSync(scriptPath, script, 'utf8')
  return scriptPath
}

async function withAsyncTempDir(
  prefix: string,
  fn: (tempDir: string) => Promise<void>,
): Promise<void> {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), prefix))
  try {
    await fn(tempDir)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

describe('createFactoryRunner', () => {
  it('runs start mode with exact args, cwd, streamed stdout/stderr, and log footer', async () => {
    await withAsyncTempDir('dfd-runner-start-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      const answerTempRoot = path.join(tempDir, 'tmp')
      const reportPath = path.join(tempDir, 'report.json')
      mkdirSync(agentEveDir, { recursive: true })
      mkdirSync(answerTempRoot, { recursive: true })

      const fakeRunnerPath = writeFakeRunnerScript(tempDir, {
        reportPath,
        stdoutLines: ['factory stdout line 1', 'factory stdout line 2'],
        stderrLines: ['factory stderr warning'],
        exitCode: 0,
      })

      const fixedDate = new Date('2026-12-21T21:45:00.000Z')
      const runner = createFactoryRunner({
        config: {
          agentEvePath: agentEveDir,
          factoryCommand: [process.execPath, fakeRunnerPath],
        },
        logsDir,
        tempRootDir: answerTempRoot,
        now: () => fixedDate,
      })

      const result = await runner.run({
        repo: 'acme/widget',
        issue: 42,
        mode: 'start',
      })

      expect(result.status).toBe('completed')
      if (result.status !== 'completed') {
        throw new Error('Expected completed result')
      }

      expect(result.ok).toBe(true)
      expect(result.exitCode).toBe(0)
      expect(result.signal).toBeNull()
      expect(result.repo).toBe('acme/widget')
      expect(result.issue).toBe(42)
      expect(result.mode).toBe('start')
      expect(result.durationMs).toBeGreaterThanOrEqual(0)
      expect(result.logPath).toBe(
        path.join(logsDir, 'acme', 'widget', '42-2026-12-21T21-45-00-000Z.log'),
      )

      const report = JSON.parse(readFileSync(reportPath, 'utf8')) as FakeRunnerReport
      expect(report.args).toEqual(['--repo', 'acme/widget', '--issue', '42'])
      expect(path.resolve(report.cwd)).toBe(path.resolve(agentEveDir))

      const logContent = readFileSync(result.logPath, 'utf8')
      expect(logContent).toContain('factory stdout line 1')
      expect(logContent).toContain('factory stdout line 2')
      expect(logContent).toContain('factory stderr warning')
      expect(logContent).toContain('exitCode: 0')
    })
  })

  it('forwards optional config flags and lets per-request overrides take precedence', async () => {
    await withAsyncTempDir('dfd-runner-flags-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      const reportPath = path.join(tempDir, 'report.json')
      mkdirSync(agentEveDir, { recursive: true })

      const fakeRunnerPath = writeFakeRunnerScript(tempDir, {
        reportPath,
        exitCode: 0,
      })

      const runner = createFactoryRunner({
        config: {
          agentEvePath: agentEveDir,
          factoryCommand: [process.execPath, fakeRunnerPath],
          workspaceRoot: '/config/workspace',
          allowRemoteStore: true,
        },
        logsDir,
      })

      const defaultResult = await runner.run({
        repo: 'acme/widget',
        issue: 10,
        mode: 'start',
      })
      expect(defaultResult.status).toBe('completed')

      const defaultReport = JSON.parse(readFileSync(reportPath, 'utf8')) as FakeRunnerReport
      expect(defaultReport.args).toEqual([
        '--repo',
        'acme/widget',
        '--issue',
        '10',
        '--workspace-root',
        '/config/workspace',
        '--allow-remote-store',
      ])

      const overrideResult = await runner.run({
        repo: 'acme/widget',
        issue: 11,
        mode: 'start',
        workspaceRoot: '/override/workspace',
        allowRemoteStore: false,
      })
      expect(overrideResult.status).toBe('completed')

      const overrideReport = JSON.parse(readFileSync(reportPath, 'utf8')) as FakeRunnerReport
      expect(overrideReport.args).toEqual([
        '--repo',
        'acme/widget',
        '--issue',
        '11',
        '--workspace-root',
        '/override/workspace',
      ])
    })
  })

  it.each([1, 42])('propagates non-zero exit code %i and records it in the log', async (code) => {
    await withAsyncTempDir(`dfd-runner-exit-${code}-`, async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      mkdirSync(agentEveDir, { recursive: true })

      const fakeRunnerPath = writeFakeRunnerScript(tempDir, {
        stderrLines: [`failing with code ${code}`],
        exitCode: code,
      })

      const runner = createFactoryRunner({
        config: {
          agentEvePath: agentEveDir,
          factoryCommand: [process.execPath, fakeRunnerPath],
        },
        logsDir,
      })

      const result = await runner.run({
        repo: 'acme/widget',
        issue: 7,
        mode: 'start',
      })

      expect(result.status).toBe('completed')
      if (result.status !== 'completed') {
        throw new Error('Expected completed result')
      }

      expect(result.ok).toBe(false)
      expect(result.exitCode).toBe(code)
      expect(result.signal).toBeNull()

      const logContent = readFileSync(result.logPath, 'utf8')
      expect(logContent).toContain(`failing with code ${code}`)
      expect(logContent).toContain(`exitCode: ${code}`)
    })
  })

  it('redacts synthetic canary tokens and custom secrets from stdout and stderr in run logs', async () => {
    await withAsyncTempDir('dfd-runner-redact-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      mkdirSync(agentEveDir, { recursive: true })

      const canaryToken = ['ghp', 'FactoryLogCanaryToken012345678'].join('_')
      const customSecret = ['custom', 'secret', 'value', '987654'].join('-')

      const fakeRunnerPath = writeFakeRunnerScript(tempDir, {
        stdoutLines: [`stdout leaked ${canaryToken} and ${customSecret}`],
        stderrLines: [`stderr leaked ${canaryToken} and ${customSecret}`],
        exitCode: 0,
      })

      const runner = createFactoryRunner({
        config: {
          agentEvePath: agentEveDir,
          factoryCommand: [process.execPath, fakeRunnerPath],
        },
        logsDir,
        secrets: [customSecret],
      })

      const result = await runner.run({
        repo: 'acme/widget',
        issue: 99,
        mode: 'start',
      })

      expect(result.status).toBe('completed')
      if (result.status !== 'completed') {
        throw new Error('Expected completed result')
      }

      const logContent = readFileSync(result.logPath, 'utf8')
      expect(logContent).toContain('[REDACTED]')
      expect(logContent).not.toContain(canaryToken)
      expect(logContent).not.toContain(customSecret)
    })
  })

  it('redacts a synthetic GitHub canary token split across separate stdout.write chunks', async () => {
    await withAsyncTempDir('dfd-runner-redact-split-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      mkdirSync(agentEveDir, { recursive: true })

      const part1 = ['ghp', 'Split'].join('_')
      const part2 = 'CanaryToken0123456789'
      const fullToken = `${part1}${part2}`

      const fakeRunnerPath = path.join(tempDir, 'split-canary-runner.mjs')
      writeFileSync(
        fakeRunnerPath,
        `
const part1 = ${JSON.stringify(part1)}
const part2 = ${JSON.stringify(part2)}
process.stdout.write('token=' + part1)
setTimeout(() => {
  process.stdout.write(part2 + '\\n')
  process.exit(0)
}, 40)
`,
        'utf8',
      )

      const runner = createFactoryRunner({
        config: {
          agentEvePath: agentEveDir,
          factoryCommand: [process.execPath, fakeRunnerPath],
        },
        logsDir,
      })

      const result = await runner.run({
        repo: 'acme/widget',
        issue: 100,
        mode: 'start',
      })

      expect(result.status).toBe('completed')
      if (result.status !== 'completed') {
        throw new Error('Expected completed result')
      }

      const logContent = readFileSync(result.logPath, 'utf8')
      expect(logContent).toContain('token=[REDACTED]')
      expect(logContent).not.toContain(fullToken)
      expect(logContent).not.toContain(part1)
      expect(logContent).not.toContain(part2)
      expect(logContent).not.toContain([part1, part2].join(''))
    })
  })

  it('flushes trailing partial lines for stdout and stderr on close and redacts split stderr tokens', async () => {
    await withAsyncTempDir('dfd-runner-partial-flush-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      mkdirSync(agentEveDir, { recursive: true })

      const errPart1 = ['gho', 'Part1'].join('_')
      const errPart2 = 'StderrSecret987654321'
      const fullErrToken = `${errPart1}${errPart2}`

      const fakeRunnerPath = path.join(tempDir, 'partial-flush-runner.mjs')
      writeFileSync(
        fakeRunnerPath,
        `
process.stdout.write('partial-stdout-no-newline')
process.stderr.write('stderr-token=' + ${JSON.stringify(errPart1)})
setTimeout(() => {
  process.stderr.write(${JSON.stringify(errPart2)})
  process.exit(0)
}, 40)
`,
        'utf8',
      )

      const runner = createFactoryRunner({
        config: {
          agentEvePath: agentEveDir,
          factoryCommand: [process.execPath, fakeRunnerPath],
        },
        logsDir,
      })

      const result = await runner.run({
        repo: 'acme/widget',
        issue: 101,
        mode: 'start',
      })

      expect(result.status).toBe('completed')
      if (result.status !== 'completed') {
        throw new Error('Expected completed result')
      }

      const logContent = readFileSync(result.logPath, 'utf8')
      expect(logContent).toContain('partial-stdout-no-newline')
      expect(logContent).toContain('stderr-token=[REDACTED]')
      expect(logContent).not.toContain(fullErrToken)
      expect(logContent).not.toContain(errPart1)
      expect(logContent).not.toContain(errPart2)
    })
  })

  it('writes 0600 answer file for resume runs, hides replyBody from argv/logs, and deletes it on exit 0', async () => {
    await withAsyncTempDir('dfd-runner-resume-ok-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      const tempRootDir = path.join(tempDir, 'answer-tmp')
      const reportPath = path.join(tempDir, 'report.json')
      mkdirSync(agentEveDir, { recursive: true })
      mkdirSync(tempRootDir, { recursive: true })

      const fakeRunnerPath = writeFakeRunnerScript(tempDir, {
        reportPath,
        stdoutLines: ['resumed successfully'],
        exitCode: 0,
      })

      const replyBody = 'Approve deployment.\nUse the blue/green strategy.\nSECRET_REPLY_MARKER_42'

      const runner = createFactoryRunner({
        config: {
          agentEvePath: agentEveDir,
          factoryCommand: [process.execPath, fakeRunnerPath],
        },
        logsDir,
        tempRootDir,
      })

      const result = await runner.run({
        repo: 'acme/widget',
        issue: 15,
        mode: 'resume',
        replyBody,
      })

      expect(result.status).toBe('completed')
      if (result.status !== 'completed') {
        throw new Error('Expected completed result')
      }

      expect(result.ok).toBe(true)
      expect(result.mode).toBe('resume')

      const report = JSON.parse(readFileSync(reportPath, 'utf8')) as FakeRunnerReport
      expect(report.args).toContain('--resume')
      expect(report.args).toContain('--answer-file')
      expect(report.args.join(' ')).not.toContain(replyBody)
      expect(report.args.join(' ')).not.toContain('SECRET_REPLY_MARKER_42')
      expect(report.answerContent).toBe(replyBody)
      expect(report.answerFilePath).toBeDefined()

      if (process.platform !== 'win32') {
        expect(report.answerMode).toBe(0o600)
      }

      expect(existsSync(report.answerFilePath!)).toBe(false)
      expect(existsSync(path.dirname(report.answerFilePath!))).toBe(false)
      expect(readdirSync(tempRootDir)).toEqual([])

      const logContent = readFileSync(result.logPath, 'utf8')
      expect(logContent).not.toContain(replyBody)
      expect(logContent).not.toContain('SECRET_REPLY_MARKER_42')
    })
  })

  it('cleans up answer file and temp dir when resume run exits non-zero', async () => {
    await withAsyncTempDir('dfd-runner-resume-fail-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      const tempRootDir = path.join(tempDir, 'answer-tmp')
      const reportPath = path.join(tempDir, 'report.json')
      mkdirSync(agentEveDir, { recursive: true })
      mkdirSync(tempRootDir, { recursive: true })

      const fakeRunnerPath = writeFakeRunnerScript(tempDir, {
        reportPath,
        exitCode: 1,
      })

      const runner = createFactoryRunner({
        config: {
          agentEvePath: agentEveDir,
          factoryCommand: [process.execPath, fakeRunnerPath],
        },
        logsDir,
        tempRootDir,
      })

      const result = await runner.run({
        repo: 'acme/widget',
        issue: 16,
        mode: 'resume',
        replyBody: 'retry with different approach',
      })

      expect(result.status).toBe('completed')
      if (result.status !== 'completed') {
        throw new Error('Expected completed result')
      }

      expect(result.ok).toBe(false)
      expect(result.exitCode).toBe(1)

      const report = JSON.parse(readFileSync(reportPath, 'utf8')) as FakeRunnerReport
      expect(report.answerFilePath).toBeDefined()
      expect(existsSync(report.answerFilePath!)).toBe(false)
      expect(existsSync(path.dirname(report.answerFilePath!))).toBe(false)
      expect(readdirSync(tempRootDir)).toEqual([])
    })
  })

  it('cleans up answer file, releases lock, and redacts spawn errors on spawn failure', async () => {
    await withAsyncTempDir('dfd-runner-spawn-error-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      const tempRootDir = path.join(tempDir, 'answer-tmp')
      mkdirSync(agentEveDir, { recursive: true })
      mkdirSync(tempRootDir, { recursive: true })

      const canaryToken = ['ghp', 'SpawnErrorCanaryToken987654321'].join('_')
      let capturedAnswerPath: string | undefined

      const failingSpawn = vi.fn((_command: string, args: readonly string[]) => {
        const answerIdx = args.indexOf('--answer-file')
        capturedAnswerPath = answerIdx !== -1 ? args[answerIdx + 1] : undefined

        const child = new EventEmitter() as ChildProcess
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        queueMicrotask(() => {
          child.emit('error', new Error(`spawn failed with ${canaryToken}`))
        })
        return child
      }) as unknown as typeof nodeSpawn

      const runner = createFactoryRunner({
        config: {
          agentEvePath: agentEveDir,
          factoryCommand: [process.execPath, 'runner.mjs'],
        },
        logsDir,
        tempRootDir,
        spawnImpl: failingSpawn,
      })

      let caughtError: unknown
      try {
        await runner.run({
          repo: 'acme/widget',
          issue: 20,
          mode: 'resume',
          replyBody: 'sensitive reply',
        })
      } catch (error) {
        caughtError = error
      }

      expect(caughtError).toBeInstanceOf(FactoryRunnerError)
      expect((caughtError as Error).message).toContain('[REDACTED]')
      expect((caughtError as Error).message).not.toContain(canaryToken)
      expect(capturedAnswerPath).toBeDefined()
      expect(existsSync(capturedAnswerPath!)).toBe(false)
      expect(existsSync(path.dirname(capturedAnswerPath!))).toBe(false)
      expect(readdirSync(tempRootDir)).toEqual([])
      expect(runner.isRunning('acme/widget', 20)).toBe(false)
    })
  })

  it('guards per repo#issue concurrency case-insensitively while allowing different issues in parallel', async () => {
    await withAsyncTempDir('dfd-runner-concurrency-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      const countPath = path.join(tempDir, 'spawn-count.log')
      mkdirSync(agentEveDir, { recursive: true })

      const fakeRunnerPath = writeFakeRunnerScript(tempDir, {
        countPath,
        delayMs: 250,
        exitCode: 0,
      })

      const runner = createFactoryRunner({
        config: {
          agentEvePath: agentEveDir,
          factoryCommand: [process.execPath, fakeRunnerPath],
        },
        logsDir,
      })

      const run1Promise = runner.run({
        repo: 'acme/widget',
        issue: 5,
        mode: 'start',
      })

      expect(runner.isRunning('acme/widget', 5)).toBe(true)
      expect(runner.isRunning('ACME/Widget', 5)).toBe(true)

      const busyResult = await runner.run({
        repo: 'Acme/Widget',
        issue: 5,
        mode: 'start',
      })
      expect(busyResult.status).toBe('busy')
      if (busyResult.status !== 'busy') {
        throw new Error('Expected busy result')
      }
      expect(busyResult.repo).toBe('Acme/Widget')
      expect(busyResult.issue).toBe(5)
      expect(busyResult.activeRunStartedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

      const parallelResult = await runner.run({
        repo: 'acme/widget',
        issue: 6,
        mode: 'start',
      })
      expect(parallelResult.status).toBe('completed')
      if (parallelResult.status === 'completed') {
        expect(parallelResult.ok).toBe(true)
      }

      const run1Result = await run1Promise
      expect(run1Result.status).toBe('completed')
      expect(runner.isRunning('acme/widget', 5)).toBe(false)

      // Only 2 processes should have spawned so far (issue 5 + issue 6, NOT the busy call)
      const countLinesBeforeRerun = readFileSync(countPath, 'utf8').trim().split('\n')
      expect(countLinesBeforeRerun).toHaveLength(2)

      // Subsequent run on the same repo#issue succeeds after lock is released
      const run3Result = await runner.run({
        repo: 'acme/widget',
        issue: 5,
        mode: 'start',
      })
      expect(run3Result.status).toBe('completed')
      if (run3Result.status === 'completed') {
        expect(run3Result.ok).toBe(true)
      }
    })
  })

  it('does not duplicate prefix args for default npm run df:local-run -- and passes shell: false', async () => {
    await withAsyncTempDir('dfd-runner-npm-contract-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      mkdirSync(agentEveDir, { recursive: true })
      writeFileSync(
        path.join(agentEveDir, 'package.json'),
        JSON.stringify({ name: 'agent-eve', scripts: { 'df:local-run': 'tsx src/index.ts' } }),
        'utf8',
      )

      let capturedCommand = ''
      let capturedArgs: readonly string[] = []
      let capturedOptions: Record<string, unknown> = {}

      const mockSpawn = vi.fn(
        (command: string, args: readonly string[], options: Record<string, unknown>) => {
          capturedCommand = command
          capturedArgs = args
          capturedOptions = options

          const child = new EventEmitter() as ChildProcess
          const stdout = new PassThrough()
          const stderr = new PassThrough()
          child.stdout = stdout
          child.stderr = stderr
          queueMicrotask(() => {
            stdout.end('ok\n')
            stderr.end()
            child.emit('close', 0, null)
          })
          return child
        },
      ) as unknown as typeof nodeSpawn

      const runner = createFactoryRunner({
        config: {
          agentEvePath: agentEveDir,
          factoryCommand: ['npm', 'run', 'df:local-run', '--'],
        },
        logsDir,
        spawnImpl: mockSpawn,
      })

      const result = await runner.run({
        repo: 'acme/widget',
        issue: 3,
        mode: 'start',
      })

      expect(result.status).toBe('completed')
      expect(mockSpawn).toHaveBeenCalledTimes(1)
      expect(capturedCommand.length).toBeGreaterThan(0)
      expect(capturedOptions).toEqual({
        cwd: agentEveDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      })

      // Ensure 'run', 'df:local-run', '--' appear exactly once, not duplicated
      expect(capturedArgs.filter((arg) => arg === 'df:local-run')).toHaveLength(1)
      expect(capturedArgs.slice(-7)).toEqual([
        'run',
        'df:local-run',
        '--',
        '--repo',
        'acme/widget',
        '--issue',
        '3',
      ])
    })
  })

  it('throws FactoryRunnerError before spawning or creating log/answer files when agentEvePath is invalid', async () => {
    await withAsyncTempDir('dfd-runner-invalid-path-', async (tempDir) => {
      const missingAgentEveDir = path.join(tempDir, 'missing-agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      const tempRootDir = path.join(tempDir, 'answer-tmp')
      mkdirSync(logsDir, { recursive: true })
      mkdirSync(tempRootDir, { recursive: true })

      const mockSpawn = vi.fn() as unknown as typeof nodeSpawn

      const runner = createFactoryRunner({
        config: {
          agentEvePath: missingAgentEveDir,
          factoryCommand: ['npm', 'run', 'df:local-run', '--'],
        },
        logsDir,
        tempRootDir,
        spawnImpl: mockSpawn,
      })

      await expect(
        runner.run({
          repo: 'acme/widget',
          issue: 8,
          mode: 'resume',
          replyBody: 'should never be written',
        }),
      ).rejects.toThrow(FactoryRunnerError)

      expect(mockSpawn).not.toHaveBeenCalled()
      expect(readdirSync(logsDir)).toEqual([])
      expect(readdirSync(tempRootDir)).toEqual([])
      expect(runner.isRunning('acme/widget', 8)).toBe(false)
    })
  })

  it('wraps synchronous spawnImpl throws in redacted FactoryRunnerError, cleans up answer file, and releases lock', async () => {
    await withAsyncTempDir('dfd-runner-sync-spawn-throw-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      const tempRootDir = path.join(tempDir, 'answer-tmp')
      mkdirSync(agentEveDir, { recursive: true })
      mkdirSync(tempRootDir, { recursive: true })

      const canaryToken = ['ghp', 'SyncSpawnCanaryToken123456789'].join('_')
      const customSecret = ['sync', 'spawn', 'secret', '999'].join('-')
      let capturedAnswerPath: string | undefined

      const throwingSpawn = vi.fn((_command: string, args: readonly string[]) => {
        const answerIdx = args.indexOf('--answer-file')
        capturedAnswerPath = answerIdx !== -1 ? args[answerIdx + 1] : undefined
        throw new Error(`sync EACCES ${canaryToken} ${customSecret}`)
      }) as unknown as typeof nodeSpawn

      const runner = createFactoryRunner({
        config: {
          agentEvePath: agentEveDir,
          factoryCommand: [process.execPath, 'runner.mjs'],
        },
        logsDir,
        tempRootDir,
        spawnImpl: throwingSpawn,
        secrets: [customSecret],
      })

      let caughtError: unknown
      try {
        await runner.run({
          repo: 'acme/widget',
          issue: 21,
          mode: 'resume',
          replyBody: 'sensitive sync reply',
        })
      } catch (error) {
        caughtError = error
      }

      expect(caughtError).toBeInstanceOf(FactoryRunnerError)
      expect((caughtError as Error).message).toContain('[REDACTED]')
      expect((caughtError as Error).message).not.toContain(canaryToken)
      expect((caughtError as Error).message).not.toContain(customSecret)
      expect(capturedAnswerPath).toBeDefined()
      expect(existsSync(capturedAnswerPath!)).toBe(false)
      expect(existsSync(path.dirname(capturedAnswerPath!))).toBe(false)
      expect(readdirSync(tempRootDir)).toEqual([])
      expect(runner.isRunning('acme/widget', 21)).toBe(false)
    })
  })

  it('decodes multi-byte UTF-8 sequences split across stdout and stderr chunks without replacement characters', async () => {
    await withAsyncTempDir('dfd-runner-utf8-split-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      mkdirSync(agentEveDir, { recursive: true })

      const rocketBytes = Buffer.from('🚀', 'utf8')
      const accentBytes = Buffer.from('é', 'utf8')

      const chunkedSpawn = vi.fn(() => {
        const child = new EventEmitter() as ChildProcess
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        child.stdout = stdout
        child.stderr = stderr

        queueMicrotask(() => {
          stdout.write(Buffer.concat([Buffer.from('out: '), rocketBytes.subarray(0, 2)]))
          queueMicrotask(() => {
            stdout.end(Buffer.concat([rocketBytes.subarray(2), Buffer.from('\n')]))
            stderr.write(Buffer.concat([Buffer.from('err: '), accentBytes.subarray(0, 1)]))
            queueMicrotask(() => {
              stderr.end(Buffer.concat([accentBytes.subarray(1), Buffer.from('\n')]))
              child.emit('close', 0, null)
            })
          })
        })

        return child
      }) as unknown as typeof nodeSpawn

      const runner = createFactoryRunner({
        config: {
          agentEvePath: agentEveDir,
          factoryCommand: [process.execPath, 'runner.mjs'],
        },
        logsDir,
        spawnImpl: chunkedSpawn,
      })

      const result = await runner.run({
        repo: 'acme/widget',
        issue: 22,
        mode: 'start',
      })

      expect(result.status).toBe('completed')
      if (result.status !== 'completed') {
        throw new Error('Expected completed result')
      }

      const logContent = readFileSync(result.logPath, 'utf8')
      expect(logContent).toContain('out: 🚀')
      expect(logContent).toContain('err: é')
      expect(logContent).not.toContain('\uFFFD')
    })
  })

  it('records logStream errors without crashing, throws redacted FactoryRunnerError, and cleans up resources', async () => {
    await withAsyncTempDir('dfd-runner-log-stream-eisdir-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      const tempRootDir = path.join(tempDir, 'answer-tmp')
      mkdirSync(agentEveDir, { recursive: true })
      mkdirSync(tempRootDir, { recursive: true })

      const fixedDate = new Date('2026-12-21T22:00:00.000Z')
      const collidingLogPath = buildRunLogPath(logsDir, 'acme/widget', 23, fixedDate)
      // Pre-create a directory at the exact logPath so createWriteStream emits EISDIR asynchronously
      mkdirSync(collidingLogPath, { recursive: true })

      const fakeRunnerPath = writeFakeRunnerScript(tempDir, {
        stdoutLines: ['hello'],
        delayMs: 50,
        exitCode: 0,
      })

      const runner = createFactoryRunner({
        config: {
          agentEvePath: agentEveDir,
          factoryCommand: [process.execPath, fakeRunnerPath],
        },
        logsDir,
        tempRootDir,
        now: () => fixedDate,
      })

      await expect(
        runner.run({
          repo: 'acme/widget',
          issue: 23,
          mode: 'resume',
          replyBody: 'cleanup despite log error',
        }),
      ).rejects.toThrow(FactoryRunnerError)

      expect(readdirSync(tempRootDir)).toEqual([])
      expect(runner.isRunning('acme/widget', 23)).toBe(false)
    })
  })

  it('redacts secrets in logStream error messages and does not mask a primary spawn error', async () => {
    await withAsyncTempDir('dfd-runner-log-stream-mock-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      const tempRootDir = path.join(tempDir, 'answer-tmp')
      mkdirSync(agentEveDir, { recursive: true })
      mkdirSync(tempRootDir, { recursive: true })

      const canaryToken = ['ghp', 'LogStreamCanaryToken456789012'].join('_')
      const fsActual = await vi.importActual<typeof import('node:fs')>('node:fs')

      try {
        vi.resetModules()
        vi.doMock('node:fs', () => ({
          ...fsActual,
          createWriteStream: () => {
            const fakeStream = new PassThrough() as unknown as import('node:fs').WriteStream
            queueMicrotask(() => {
              fakeStream.emit('error', new Error(`disk full ${canaryToken}`))
            })
            return fakeStream
          },
        }))

        const mod = await import('../src/factory-runner.js')

        const okSpawn = vi.fn(() => {
          const child = new EventEmitter() as ChildProcess
          const stdout = new PassThrough()
          const stderr = new PassThrough()
          child.stdout = stdout
          child.stderr = stderr
          setTimeout(() => {
            stdout.end()
            stderr.end()
            child.emit('close', 0, null)
          }, 20)
          return child
        }) as unknown as typeof nodeSpawn

        const runner = mod.createFactoryRunner({
          config: {
            agentEvePath: agentEveDir,
            factoryCommand: [process.execPath, 'runner.mjs'],
          },
          logsDir,
          tempRootDir,
          spawnImpl: okSpawn,
        })

        let logErr: unknown
        try {
          await runner.run({
            repo: 'acme/widget',
            issue: 24,
            mode: 'resume',
            replyBody: 'reply',
          })
        } catch (error) {
          logErr = error
        }

        expect(logErr).toBeInstanceOf(mod.FactoryRunnerError)
        expect((logErr as Error).message).toContain('[REDACTED]')
        expect((logErr as Error).message).not.toContain(canaryToken)
        expect(readdirSync(tempRootDir)).toEqual([])
        expect(runner.isRunning('acme/widget', 24)).toBe(false)

        // When spawn also fails, primary spawn error is preserved (not masked by logStream error)
        const failSpawn = vi.fn(() => {
          throw new Error('primary spawn failure')
        }) as unknown as typeof nodeSpawn

        const runner2 = mod.createFactoryRunner({
          config: {
            agentEvePath: agentEveDir,
            factoryCommand: [process.execPath, 'runner.mjs'],
          },
          logsDir,
          tempRootDir,
          spawnImpl: failSpawn,
        })

        await expect(
          runner2.run({
            repo: 'acme/widget',
            issue: 25,
            mode: 'resume',
            replyBody: 'reply',
          }),
        ).rejects.toThrow('primary spawn failure')
        expect(runner2.isRunning('acme/widget', 25)).toBe(false)
      } finally {
        vi.doUnmock('node:fs')
        vi.resetModules()
      }
    })
  })

  it('always releases activeRuns lock and preserves primary error even if rmSync or closeWriteStream throws in finally', async () => {
    await withAsyncTempDir('dfd-runner-finally-resilience-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      const tempRootDir = path.join(tempDir, 'answer-tmp')
      mkdirSync(agentEveDir, { recursive: true })
      mkdirSync(tempRootDir, { recursive: true })

      const fsActual = await vi.importActual<typeof import('node:fs')>('node:fs')

      try {
        vi.resetModules()
        vi.doMock('node:fs', () => ({
          ...fsActual,
          createWriteStream: () => {
            const fakeStream = new PassThrough() as unknown as import('node:fs').WriteStream
            fakeStream.end = (() => {
              throw new Error('stream close boom')
            }) as unknown as typeof fakeStream.end
            return fakeStream
          },
          rmSync: () => {
            throw new Error('rmSync EPERM boom')
          },
        }))

        const mod = await import('../src/factory-runner.js')

        const failSpawn = vi.fn(() => {
          throw new Error('primary spawn error')
        }) as unknown as typeof nodeSpawn

        const runner = mod.createFactoryRunner({
          config: {
            agentEvePath: agentEveDir,
            factoryCommand: [process.execPath, 'runner.mjs'],
          },
          logsDir,
          tempRootDir,
          spawnImpl: failSpawn,
        })

        let caught: unknown
        try {
          await runner.run({
            repo: 'acme/widget',
            issue: 26,
            mode: 'resume',
            replyBody: 'reply',
          })
        } catch (error) {
          caught = error
        }

        expect(caught).toBeInstanceOf(mod.FactoryRunnerError)
        expect((caught as Error).message).toContain('primary spawn error')
        expect(runner.isRunning('acme/widget', 26)).toBe(false)
      } finally {
        vi.doUnmock('node:fs')
        vi.resetModules()
      }
    })
  })

  it('rejects non-string options.config.agentEvePath with FactoryRunnerError instead of TypeError', async () => {
    await withAsyncTempDir('dfd-runner-non-string-path-', async (tempDir) => {
      const logsDir = path.join(tempDir, 'logs')
      const runner = createFactoryRunner({
        config: {
          agentEvePath: undefined as unknown as string,
          factoryCommand: ['npm', 'run', 'df:local-run', '--'],
        },
        logsDir,
      })

      await expect(
        runner.run({
          repo: 'acme/widget',
          issue: 27,
          mode: 'start',
        }),
      ).rejects.toThrow(new FactoryRunnerError('agentEvePath must be a non-empty string.'))
    })
  })

  it('creates run logs with mode 0o600', async () => {
    await withAsyncTempDir('dfd-runner-log-mode-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      mkdirSync(agentEveDir, { recursive: true })

      const fsActual = await vi.importActual<typeof import('node:fs')>('node:fs')
      let capturedCreateWriteStreamOptions: unknown

      try {
        vi.resetModules()
        vi.doMock('node:fs', () => ({
          ...fsActual,
          createWriteStream: (filePath: string, opts: unknown) => {
            capturedCreateWriteStreamOptions = opts
            return fsActual.createWriteStream(
              filePath,
              opts as Parameters<typeof fsActual.createWriteStream>[1],
            )
          },
        }))

        const mod = await import('../src/factory-runner.js')
        const okSpawn = vi.fn(() => {
          const child = new EventEmitter() as ChildProcess
          const stdout = new PassThrough()
          const stderr = new PassThrough()
          child.stdout = stdout
          child.stderr = stderr
          queueMicrotask(() => {
            stdout.end('done\n')
            stderr.end()
            child.emit('close', 0, null)
          })
          return child
        }) as unknown as typeof nodeSpawn

        const runner = mod.createFactoryRunner({
          config: {
            agentEvePath: agentEveDir,
            factoryCommand: [process.execPath, 'runner.mjs'],
          },
          logsDir,
          spawnImpl: okSpawn,
        })

        const result = await runner.run({
          repo: 'acme/widget',
          issue: 28,
          mode: 'start',
        })

        expect(result.status).toBe('completed')
        expect(capturedCreateWriteStreamOptions).toEqual({
          encoding: 'utf8',
          flags: 'w',
          mode: 0o600,
        })
        if (result.status === 'completed' && process.platform !== 'win32') {
          expect(statSync(result.logPath).mode & 0o777).toBe(0o600)
        }
      } finally {
        vi.doUnmock('node:fs')
        vi.resetModules()
      }
    })
  })

  it('forwards resolved.env (e.g. ELECTRON_RUN_AS_NODE=1) to spawnImpl options.env', async () => {
    await withAsyncTempDir('dfd-runner-electron-env-', async (tempDir) => {
      const agentEveDir = path.join(tempDir, 'agent-eve')
      const logsDir = path.join(tempDir, 'logs')
      mkdirSync(agentEveDir, { recursive: true })

      let capturedSpawnOptions: { env?: NodeJS.ProcessEnv } | undefined
      const mockSpawn = vi.fn((_cmd: string, _args: readonly string[], opts?: unknown) => {
        capturedSpawnOptions = opts as { env?: NodeJS.ProcessEnv } | undefined
        const child = new EventEmitter() as ChildProcess
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        child.stdout = stdout
        child.stderr = stderr
        queueMicrotask(() => {
          stdout.end('ok\n')
          stderr.end()
          child.emit('close', 0, null)
        })
        return child
      }) as unknown as typeof nodeSpawn

      const runner = createFactoryRunner({
        config: {
          agentEvePath: agentEveDir,
          factoryCommand: [process.execPath, 'runner.mjs'],
        },
        logsDir,
        spawnImpl: mockSpawn,
        resolveSpawnCommand: () => ({
          command: 'C:\\App\\electron.exe',
          prefixArgs: ['C:\\tools\\npm-cli.js', 'run', 'df:local-run', '--'],
          env: { ELECTRON_RUN_AS_NODE: '1' },
        }),
      })

      const result = await runner.run({
        repo: 'acme/widget',
        issue: 29,
        mode: 'start',
      })

      expect(result.status).toBe('completed')
      expect(capturedSpawnOptions?.env?.ELECTRON_RUN_AS_NODE).toBe('1')
    })
  })
})
