import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildFactoryArgs,
  buildRunLogPath,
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
