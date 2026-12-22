import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CONFIG_FILE_NAME,
  ConfigError,
  DEFAULT_FACTORY_COMMAND,
  loadConfig,
  MAX_POLL_INTERVAL_SECONDS,
  MIN_POLL_INTERVAL_SECONDS,
  resolveConfigPath,
  validateConfig,
} from '../src/config.js'

function makeValidRawConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    watchedRepos: ['owner/repo'],
    agentEvePath: '/path/to/agent-eve',
    allowedUsers: ['alice'],
    pollIntervalSeconds: 60,
    factoryCommand: [...DEFAULT_FACTORY_COMMAND],
    ...overrides,
  }
}

function catchConfigError(fn: () => unknown): ConfigError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError)
    return error as ConfigError
  }
  throw new Error('Expected ConfigError to be thrown')
}

describe('config constants', () => {
  it('exports expected default constants', () => {
    expect(CONFIG_FILE_NAME).toBe('dark-factory-desktop.config.json')
    expect(MIN_POLL_INTERVAL_SECONDS).toBe(5)
    expect(MAX_POLL_INTERVAL_SECONDS).toBe(3600)
    expect(DEFAULT_FACTORY_COMMAND).toEqual(['npm', 'run', 'df:local-run', '--'])
  })
})

describe('ConfigError', () => {
  it('formats message with and without configPath', () => {
    const withoutPath = new ConfigError(['Issue A', 'Issue B'])
    expect(withoutPath.name).toBe('ConfigError')
    expect(withoutPath.issues).toEqual(['Issue A', 'Issue B'])
    expect(withoutPath.configPath).toBeUndefined()
    expect(withoutPath.message).toBe('Invalid configuration:\n- Issue A\n- Issue B')

    const withPath = new ConfigError(['Issue A'], '/tmp/config.json')
    expect(withPath.configPath).toBe('/tmp/config.json')
    expect(withPath.message).toBe('Invalid configuration (/tmp/config.json):\n- Issue A')
  })
})

describe('resolveConfigPath', () => {
  it('uses DFD_CONFIG_PATH override when set and non-empty', () => {
    const resolved = resolveConfigPath({
      env: { DFD_CONFIG_PATH: '  ./custom/my-config.json  ' },
      platform: 'linux',
      homedir: '/home/tester',
    })

    expect(resolved).toBe(path.resolve('./custom/my-config.json'))
  })

  it('resolves win32 path with APPDATA', () => {
    const resolved = resolveConfigPath({
      env: { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' },
      platform: 'win32',
      homedir: 'C:\\Users\\alice',
    })

    expect(resolved).toBe(
      `C:\\Users\\alice\\AppData\\Roaming\\dark-factory-desktop\\${CONFIG_FILE_NAME}`,
    )
  })

  it('resolves win32 path without APPDATA using homedir fallback', () => {
    const resolved = resolveConfigPath({
      env: { APPDATA: '   ' },
      platform: 'win32',
      homedir: 'C:\\Users\\alice',
    })

    expect(resolved).toBe(
      `C:\\Users\\alice\\AppData\\Roaming\\dark-factory-desktop\\${CONFIG_FILE_NAME}`,
    )
  })

  it('resolves darwin path under Library/Application Support', () => {
    const resolved = resolveConfigPath({
      env: {},
      platform: 'darwin',
      homedir: '/Users/alice',
    })

    expect(resolved).toBe(
      `/Users/alice/Library/Application Support/dark-factory-desktop/${CONFIG_FILE_NAME}`,
    )
  })

  it('resolves linux path with XDG_CONFIG_HOME', () => {
    const resolved = resolveConfigPath({
      env: { XDG_CONFIG_HOME: '/home/alice/.custom-config' },
      platform: 'linux',
      homedir: '/home/alice',
    })

    expect(resolved).toBe(`/home/alice/.custom-config/dark-factory-desktop/${CONFIG_FILE_NAME}`)
  })

  it('resolves linux path without XDG_CONFIG_HOME using .config fallback', () => {
    const resolved = resolveConfigPath({
      env: {},
      platform: 'linux',
      homedir: '/home/alice',
    })

    expect(resolved).toBe(`/home/alice/.config/dark-factory-desktop/${CONFIG_FILE_NAME}`)
  })

  it('works with default options', () => {
    const resolved = resolveConfigPath()
    expect(typeof resolved).toBe('string')
    expect(resolved.length).toBeGreaterThan(0)
  })
})

describe('validateConfig', () => {
  it('validates and trims a valid configuration', () => {
    const result = validateConfig({
      watchedRepos: ['  owner-1/repo.one  ', 'org_2/Repo-Two'],
      agentEvePath: '  /opt/agent-eve  ',
      allowedUsers: ['  alice  ', 'a', 'dev-user-9'],
      pollIntervalSeconds: MIN_POLL_INTERVAL_SECONDS,
      factoryCommand: ['  npm ', ' run ', ' df:local-run ', ' -- '],
    })

    expect(result).toEqual({
      watchedRepos: ['owner-1/repo.one', 'org_2/Repo-Two'],
      agentEvePath: '/opt/agent-eve',
      allowedUsers: ['alice', 'a', 'dev-user-9'],
      pollIntervalSeconds: MIN_POLL_INTERVAL_SECONDS,
      factoryCommand: ['npm', 'run', 'df:local-run', '--'],
    })
  })

  it('omits optional workspaceRoot, allowRemoteStore, and statePath on 5-field config', () => {
    const cfg = validateConfig(makeValidRawConfig())
    expect('workspaceRoot' in cfg).toBe(false)
    expect('allowRemoteStore' in cfg).toBe(false)
    expect('statePath' in cfg).toBe(false)
  })

  it('validates and trims optional statePath', () => {
    const cfg = validateConfig(
      makeValidRawConfig({
        statePath: '  /var/lib/dark-factory-desktop/state.json  ',
      }),
    )
    expect(cfg.statePath).toBe('/var/lib/dark-factory-desktop/state.json')
  })

  it('validates and trims optional workspaceRoot and accepts boolean allowRemoteStore', () => {
    const withTrue = validateConfig(
      makeValidRawConfig({
        workspaceRoot: '  /tmp/workspaces  ',
        allowRemoteStore: true,
      }),
    )
    expect(withTrue.workspaceRoot).toBe('/tmp/workspaces')
    expect(withTrue.allowRemoteStore).toBe(true)

    const withFalse = validateConfig(
      makeValidRawConfig({
        workspaceRoot: '/var/workspaces',
        allowRemoteStore: false,
      }),
    )
    expect(withFalse.workspaceRoot).toBe('/var/workspaces')
    expect(withFalse.allowRemoteStore).toBe(false)
  })

  it('accepts MAX_POLL_INTERVAL_SECONDS boundary', () => {
    const result = validateConfig(
      makeValidRawConfig({ pollIntervalSeconds: MAX_POLL_INTERVAL_SECONDS }),
    )
    expect(result.pollIntervalSeconds).toBe(MAX_POLL_INTERVAL_SECONDS)
  })

  it.each([null, undefined, [], 'hello', 42, true])(
    'rejects non-object root value: %s',
    (rawValue) => {
      const error = catchConfigError(() => validateConfig(rawValue, '/etc/config.json'))
      expect(error.issues).toEqual(['Configuration must be a JSON object.'])
      expect(error.configPath).toBe('/etc/config.json')
    },
  )

  it('collects all 5 missing field issues in a single ConfigError', () => {
    const error = catchConfigError(() => validateConfig({}))
    expect(error.issues).toHaveLength(5)
    expect(error.issues.some((issue) => issue.includes('watchedRepos'))).toBe(true)
    expect(error.issues.some((issue) => issue.includes('agentEvePath'))).toBe(true)
    expect(error.issues.some((issue) => issue.includes('allowedUsers'))).toBe(true)
    expect(error.issues.some((issue) => issue.includes('pollIntervalSeconds'))).toBe(true)
    expect(error.issues.some((issue) => issue.includes('factoryCommand'))).toBe(true)
  })

  describe('watchedRepos validation', () => {
    it('rejects empty array and non-string entries', () => {
      const emptyErr = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ watchedRepos: [] })),
      )
      expect(emptyErr.issues.some((issue) => issue.includes('watchedRepos'))).toBe(true)

      const nonStrErr = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ watchedRepos: [123] })),
      )
      expect(nonStrErr.issues.some((issue) => issue.includes('watchedRepos[0]'))).toBe(true)
    })

    it.each([
      'noslash',
      'a/b/c',
      '/repo',
      'owner/',
      '../repo',
      'owner/..',
      './repo',
      'owner/.',
      'a b/c',
    ])('rejects invalid repo identifier "%s"', (badRepo) => {
      const error = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ watchedRepos: [badRepo] })),
      )
      expect(error.issues.some((issue) => issue.includes('watchedRepos[0]'))).toBe(true)
    })

    it('rejects duplicate watchedRepos case-insensitively', () => {
      const error = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ watchedRepos: ['Owner/Repo', 'owner/repo'] })),
      )
      expect(error.issues.some((issue) => issue.toLowerCase().includes('duplicate'))).toBe(true)
    })
  })

  describe('agentEvePath validation', () => {
    it.each(['', '   ', 123, null])('rejects invalid agentEvePath: %s', (badPath) => {
      const error = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ agentEvePath: badPath })),
      )
      expect(error.issues.some((issue) => issue.includes('agentEvePath'))).toBe(true)
    })
  })

  describe('allowedUsers validation', () => {
    it('rejects empty array and non-string entries', () => {
      const emptyErr = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ allowedUsers: [] })),
      )
      expect(emptyErr.issues.some((issue) => issue.includes('allowedUsers'))).toBe(true)

      const nonStrErr = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ allowedUsers: [42] })),
      )
      expect(nonStrErr.issues.some((issue) => issue.includes('allowedUsers[0]'))).toBe(true)
    })

    it.each(['-leading', 'trailing-', 'double--hyphen', 'bad_user', 'a'.repeat(40), ''])(
      'rejects invalid GitHub username "%s"',
      (badUser) => {
        const error = catchConfigError(() =>
          validateConfig(makeValidRawConfig({ allowedUsers: [badUser] })),
        )
        expect(error.issues.some((issue) => issue.includes('allowedUsers[0]'))).toBe(true)
      },
    )

    it('rejects duplicate allowedUsers case-insensitively', () => {
      const error = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ allowedUsers: ['Alice', 'alice'] })),
      )
      expect(error.issues.some((issue) => issue.toLowerCase().includes('duplicate'))).toBe(true)
    })
  })

  describe('pollIntervalSeconds validation', () => {
    it.each([10.5, 4, 3601, '30', Number.NaN, Number.POSITIVE_INFINITY])(
      'rejects invalid pollIntervalSeconds: %s',
      (badInterval) => {
        const error = catchConfigError(() =>
          validateConfig(makeValidRawConfig({ pollIntervalSeconds: badInterval })),
        )
        expect(error.issues.some((issue) => issue.includes('pollIntervalSeconds'))).toBe(true)
      },
    )
  })

  describe('factoryCommand validation', () => {
    it('rejects empty array, string instead of array, and empty/non-string elements', () => {
      const emptyErr = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ factoryCommand: [] })),
      )
      expect(emptyErr.issues.some((issue) => issue.includes('factoryCommand'))).toBe(true)

      const stringErr = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ factoryCommand: 'npm run df:local-run' })),
      )
      expect(stringErr.issues.some((issue) => issue.includes('factoryCommand'))).toBe(true)

      const emptyElemErr = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ factoryCommand: ['npm', '   '] })),
      )
      expect(emptyElemErr.issues.some((issue) => issue.includes('factoryCommand[1]'))).toBe(true)

      const nonStrElemErr = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ factoryCommand: ['npm', 99] })),
      )
      expect(nonStrElemErr.issues.some((issue) => issue.includes('factoryCommand[1]'))).toBe(true)
    })
  })

  describe('workspaceRoot validation', () => {
    it.each(['', '   ', 123, null])('rejects invalid workspaceRoot: %s', (badWorkspaceRoot) => {
      const error = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ workspaceRoot: badWorkspaceRoot })),
      )
      expect(error.issues).toEqual([
        'Field "workspaceRoot" must be a non-empty string when provided.',
      ])
    })
  })

  describe('allowRemoteStore validation', () => {
    it.each(['true', 1, null])('rejects invalid allowRemoteStore: %s', (badAllowRemoteStore) => {
      const error = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ allowRemoteStore: badAllowRemoteStore })),
      )
      expect(error.issues).toEqual(['Field "allowRemoteStore" must be a boolean when provided.'])
    })
  })

  describe('statePath validation', () => {
    it.each(['', '   ', 123, null])('rejects invalid statePath: %s', (badStatePath) => {
      const error = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ statePath: badStatePath })),
      )
      expect(error.issues).toEqual(['Field "statePath" must be a non-empty string when provided.'])
    })
  })

  describe('unknown and plaintext token keys', () => {
    it('rejects unknown keys with allowed fields list', () => {
      const error = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ extraOption: true })),
      )
      expect(error.issues).toEqual([
        'Unknown field "extraOption". Allowed fields: watchedRepos, agentEvePath, allowedUsers, pollIntervalSeconds, factoryCommand, workspaceRoot, allowRemoteStore, statePath.',
      ])
    })

    it.each([
      'githubToken',
      'github_token',
      'token',
      'pat',
      'secret',
      'apiKey',
      'api_key',
      'password',
      'credentials',
    ])('refuses plaintext token/secret key "%s" with actionable setup guidance', (secretKey) => {
      const error = catchConfigError(() =>
        validateConfig(makeValidRawConfig({ [secretKey]: 'not-allowed' })),
      )
      expect(error.issues).toEqual([
        `Field "${secretKey}" is not allowed: never store tokens or secrets in ${CONFIG_FILE_NAME}. Store your GitHub token in the OS keychain with "npm run setup".`,
      ])
    })
  })
})

describe('loadConfig', () => {
  it('loads and validates a valid JSON config file from disk', () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dfd-config-test-'))
    const filePath = path.join(tempDir, CONFIG_FILE_NAME)

    try {
      writeFileSync(
        filePath,
        JSON.stringify(
          makeValidRawConfig({
            watchedRepos: ['  acme/widget  '],
            agentEvePath: '  /srv/agent-eve  ',
          }),
          null,
          2,
        ),
        'utf8',
      )

      const loaded = loadConfig({ configPath: filePath })
      expect(loaded).toEqual({
        watchedRepos: ['acme/widget'],
        agentEvePath: '/srv/agent-eve',
        allowedUsers: ['alice'],
        pollIntervalSeconds: 60,
        factoryCommand: [...DEFAULT_FACTORY_COMMAND],
      })

      const loadedViaEnv = loadConfig({ env: { DFD_CONFIG_PATH: filePath } })
      expect(loadedViaEnv).toEqual(loaded)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('throws actionable ConfigError when file does not exist (ENOENT)', () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dfd-config-missing-'))
    const missingPath = path.join(tempDir, CONFIG_FILE_NAME)

    try {
      const error = catchConfigError(() => loadConfig({ configPath: missingPath }))
      expect(error.configPath).toBe(missingPath)
      expect(error.issues).toEqual([
        `Configuration file not found at "${missingPath}". Create it with watchedRepos, agentEvePath, allowedUsers, pollIntervalSeconds, and factoryCommand (or set DFD_CONFIG_PATH).`,
      ])
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('throws ConfigError on non-ENOENT filesystem read errors', () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dfd-config-dir-'))

    try {
      const error = catchConfigError(() => loadConfig({ configPath: tempDir }))
      expect(error.configPath).toBe(tempDir)
      expect(error.issues[0]).toContain(`Failed to read configuration file at "${tempDir}":`)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('throws ConfigError on invalid JSON syntax', () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dfd-config-bad-json-'))
    const filePath = path.join(tempDir, CONFIG_FILE_NAME)

    try {
      writeFileSync(filePath, '{ invalid json', 'utf8')
      const error = catchConfigError(() => loadConfig({ configPath: filePath }))
      expect(error.configPath).toBe(filePath)
      expect(error.issues[0]).toContain('Configuration file is not valid JSON:')
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('throws ConfigError with configPath on schema-invalid JSON', () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dfd-config-invalid-'))
    const filePath = path.join(tempDir, CONFIG_FILE_NAME)

    try {
      writeFileSync(
        filePath,
        JSON.stringify(makeValidRawConfig({ pollIntervalSeconds: 1, githubToken: 'bad' })),
        'utf8',
      )
      const error = catchConfigError(() => loadConfig({ configPath: filePath }))
      expect(error.configPath).toBe(filePath)
      expect(error.issues).toHaveLength(2)
      expect(error.message).toContain(`Invalid configuration (${filePath}):`)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})

describe('.env.example documentation (AC5)', () => {
  it('documents every variable in .env.example inside README.md', () => {
    const envExample = readFileSync(new URL('../.env.example', import.meta.url), 'utf8')
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')

    const variableNames = [...envExample.matchAll(/^([A-Z0-9_]+)=/gm)].map((match) => match[1])

    expect(variableNames.length).toBeGreaterThan(0)
    for (const variableName of variableNames) {
      expect(readme).toContain(variableName)
    }
  })
})
