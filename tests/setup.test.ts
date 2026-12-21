import { describe, expect, it, vi } from 'vitest'
import type { GitHubAuthResult } from '../src/github-auth.js'
import type { SecretStore } from '../src/keychain.js'
import { createSafeLogger, REDACTED } from '../src/logger.js'
import { runSetup, type SetupResult } from '../src/setup.js'

function makeCanaryToken(suffix = 'SetupCanaryTokenValue9876543210'): string {
  return ['ghp', suffix].join('_')
}

function createFakeStore(initialValue: string | null = null): {
  store: SecretStore
  getSecret: ReturnType<typeof vi.fn<() => Promise<string | null>>>
  setSecret: ReturnType<typeof vi.fn<(value: string) => Promise<void>>>
  deleteSecret: ReturnType<typeof vi.fn<() => Promise<boolean>>>
  current: () => string | null
} {
  let value: string | null = initialValue

  const getSecret = vi.fn<() => Promise<string | null>>(async () => value)
  const setSecret = vi.fn<(next: string) => Promise<void>>(async (next: string) => {
    value = next
  })
  const deleteSecret = vi.fn<() => Promise<boolean>>(async () => {
    if (value === null) {
      return false
    }
    value = null
    return true
  })

  return {
    store: { getSecret, setSecret, deleteSecret },
    getSecret,
    setSecret,
    deleteSecret,
    current: () => value,
  }
}

function createCapturingLogger() {
  const stdoutLines: string[] = []
  const stderrLines: string[] = []
  const logger = createSafeLogger({
    writeInfo: (line) => {
      stdoutLines.push(line)
    },
    writeError: (line) => {
      stderrLines.push(line)
    },
  })
  return { logger, stdoutLines, stderrLines }
}

function assertNoCanaryLeak(
  canary: string,
  stdoutLines: readonly string[],
  stderrLines: readonly string[],
  result: SetupResult,
): void {
  for (const line of stdoutLines) {
    expect(line).not.toContain(canary)
  }
  for (const line of stderrLines) {
    expect(line).not.toContain(canary)
  }
  expect(JSON.stringify(result)).not.toContain(canary)
}

describe('runSetup', () => {
  describe('default mode (verify-then-store)', () => {
    it('verifies token from DFD_GITHUB_TOKEN, saves to store, and logs @login', async () => {
      const canary = makeCanaryToken('EnvStoreCanary0123456789')
      const { logger, stdoutLines, stderrLines } = createCapturingLogger()
      const fakeStore = createFakeStore()
      const promptToken = vi.fn(async () => 'should-not-be-called')
      const verifyToken = vi.fn<(token: string) => Promise<GitHubAuthResult>>(async () => ({
        ok: true,
        login: 'alice',
        name: 'Alice Example',
      }))

      const result = await runSetup({
        argv: [],
        env: { DFD_GITHUB_TOKEN: `  ${canary}\n` },
        isTTY: false,
        promptToken,
        store: fakeStore.store,
        verifyToken,
        logger,
      })

      expect(result).toEqual({ ok: true, login: 'alice', mode: 'store' })
      expect(promptToken).not.toHaveBeenCalled()
      expect(verifyToken).toHaveBeenCalledWith(canary)
      expect(fakeStore.setSecret).toHaveBeenCalledTimes(1)
      expect(fakeStore.setSecret).toHaveBeenCalledWith(canary)
      expect(fakeStore.current()).toBe(canary)
      expect(stdoutLines).toEqual(['Authenticated as @alice. GitHub token saved to OS keychain.'])
      expect(stderrLines).toEqual([])
      assertNoCanaryLeak(canary, stdoutLines, stderrLines, result)
    })

    it('prompts interactively when TTY and DFD_GITHUB_TOKEN is unset, verifies, and stores token', async () => {
      const canary = makeCanaryToken('TtyStoreCanary0123456789')
      const { logger, stdoutLines, stderrLines } = createCapturingLogger()
      const fakeStore = createFakeStore()
      const promptToken = vi.fn(async () => ` ${canary} `)
      const verifyToken = vi.fn<(token: string) => Promise<GitHubAuthResult>>(async () => ({
        ok: true,
        login: 'bob',
        name: null,
      }))

      const result = await runSetup({
        argv: [],
        env: {},
        isTTY: true,
        promptToken,
        store: fakeStore.store,
        verifyToken,
        logger,
      })

      expect(result).toEqual({ ok: true, login: 'bob', mode: 'store' })
      expect(promptToken).toHaveBeenCalledTimes(1)
      expect(verifyToken).toHaveBeenCalledWith(canary)
      expect(fakeStore.setSecret).toHaveBeenCalledWith(canary)
      expect(stdoutLines).toEqual(['Authenticated as @bob. GitHub token saved to OS keychain.'])
      expect(stderrLines).toEqual([])
      assertNoCanaryLeak(canary, stdoutLines, stderrLines, result)
    })

    it('fails cleanly in non-TTY mode when DFD_GITHUB_TOKEN is not provided', async () => {
      const { logger, stdoutLines, stderrLines } = createCapturingLogger()
      const fakeStore = createFakeStore()
      const promptToken = vi.fn(async () => 'unused')
      const verifyToken = vi.fn<(token: string) => Promise<GitHubAuthResult>>()

      const result = await runSetup({
        argv: [],
        env: {},
        isTTY: false,
        promptToken,
        store: fakeStore.store,
        verifyToken,
        logger,
      })

      const expected =
        'No GitHub token provided. Set DFD_GITHUB_TOKEN or run "npm run setup" interactively in a terminal.'
      expect(result).toEqual({ ok: false, message: expected })
      expect(promptToken).not.toHaveBeenCalled()
      expect(verifyToken).not.toHaveBeenCalled()
      expect(fakeStore.setSecret).not.toHaveBeenCalled()
      expect(stdoutLines).toEqual([])
      expect(stderrLines).toEqual([expected])
    })

    it('fails cleanly when interactive prompt returns empty or whitespace-only token', async () => {
      const { logger, stdoutLines, stderrLines } = createCapturingLogger()
      const fakeStore = createFakeStore()
      const promptToken = vi.fn(async () => '   \n')
      const verifyToken = vi.fn<(token: string) => Promise<GitHubAuthResult>>()

      const result = await runSetup({
        argv: [],
        env: {},
        isTTY: true,
        promptToken,
        store: fakeStore.store,
        verifyToken,
        logger,
      })

      expect(result).toEqual({ ok: false, message: 'GitHub token cannot be empty.' })
      expect(verifyToken).not.toHaveBeenCalled()
      expect(fakeStore.setSecret).not.toHaveBeenCalled()
      expect(stdoutLines).toEqual([])
      expect(stderrLines).toEqual(['GitHub token cannot be empty.'])
    })

    it('does not store token when GitHub verification returns 401', async () => {
      const canary = makeCanaryToken('Invalid401Canary0123456789')
      const { logger, stdoutLines, stderrLines } = createCapturingLogger()
      const fakeStore = createFakeStore()
      const verifyToken = vi.fn<(token: string) => Promise<GitHubAuthResult>>(async () => ({
        ok: false,
        status: 401,
        message:
          'GitHub rejected the token (401 Unauthorized). Check that your PAT is valid and not expired.',
      }))

      const result = await runSetup({
        argv: [],
        env: { DFD_GITHUB_TOKEN: canary },
        isTTY: false,
        promptToken: vi.fn(),
        store: fakeStore.store,
        verifyToken,
        logger,
      })

      const expected =
        'GitHub token verification failed: GitHub rejected the token (401 Unauthorized). Check that your PAT is valid and not expired.'
      expect(result).toEqual({ ok: false, message: expected })
      expect(fakeStore.setSecret).not.toHaveBeenCalled()
      expect(stdoutLines).toEqual([])
      expect(stderrLines).toEqual([expected])
      assertNoCanaryLeak(canary, stdoutLines, stderrLines, result)
    })
  })

  describe('--verify mode', () => {
    it('verifies token from OS keychain and logs @login', async () => {
      const canary = makeCanaryToken('VerifyOkCanary0123456789')
      const { logger, stdoutLines, stderrLines } = createCapturingLogger()
      const fakeStore = createFakeStore(canary)
      const promptToken = vi.fn(async () => 'unused')
      const verifyToken = vi.fn<(token: string) => Promise<GitHubAuthResult>>(async () => ({
        ok: true,
        login: 'alice',
        name: 'Alice Example',
      }))

      const result = await runSetup({
        argv: ['--verify'],
        env: {},
        isTTY: false,
        promptToken,
        store: fakeStore.store,
        verifyToken,
        logger,
      })

      expect(result).toEqual({ ok: true, login: 'alice', mode: 'verify' })
      expect(fakeStore.getSecret).toHaveBeenCalledTimes(1)
      expect(verifyToken).toHaveBeenCalledWith(canary)
      expect(promptToken).not.toHaveBeenCalled()
      expect(fakeStore.setSecret).not.toHaveBeenCalled()
      expect(stdoutLines).toEqual(['Authenticated as @alice (token verified from OS keychain).'])
      expect(stderrLines).toEqual([])
      assertNoCanaryLeak(canary, stdoutLines, stderrLines, result)
    })

    it('fails with actionable message when OS keychain has no stored token', async () => {
      const { logger, stdoutLines, stderrLines } = createCapturingLogger()
      const fakeStore = createFakeStore(null)
      const verifyToken = vi.fn<(token: string) => Promise<GitHubAuthResult>>()

      const result = await runSetup({
        argv: ['--verify'],
        env: {},
        isTTY: false,
        promptToken: vi.fn(),
        store: fakeStore.store,
        verifyToken,
        logger,
      })

      const expected = 'No GitHub token found in OS keychain. Run "npm run setup" to store one.'
      expect(result).toEqual({ ok: false, message: expected })
      expect(verifyToken).not.toHaveBeenCalled()
      expect(stdoutLines).toEqual([])
      expect(stderrLines).toEqual([expected])
    })

    it('fails cleanly when stored token is rejected by GitHub', async () => {
      const canary = makeCanaryToken('Verify401Canary0123456789')
      const { logger, stdoutLines, stderrLines } = createCapturingLogger()
      const fakeStore = createFakeStore(canary)
      const verifyToken = vi.fn<(token: string) => Promise<GitHubAuthResult>>(async () => ({
        ok: false,
        status: 401,
        message: 'GitHub rejected the token (401 Unauthorized).',
      }))

      const result = await runSetup({
        argv: ['--verify'],
        env: {},
        isTTY: false,
        promptToken: vi.fn(),
        store: fakeStore.store,
        verifyToken,
        logger,
      })

      const expected =
        'GitHub token verification failed: GitHub rejected the token (401 Unauthorized).'
      expect(result).toEqual({ ok: false, message: expected })
      expect(stdoutLines).toEqual([])
      expect(stderrLines).toEqual([expected])
      assertNoCanaryLeak(canary, stdoutLines, stderrLines, result)
    })
  })

  describe('AC4 secret redaction & unexpected error handling', () => {
    it('redacts canary token when verifyToken returns an error message echoing the token', async () => {
      const canary = makeCanaryToken('EchoVerifyErrCanary0123456789')
      const { logger, stdoutLines, stderrLines } = createCapturingLogger()
      const fakeStore = createFakeStore()
      const verifyToken = vi.fn<(token: string) => Promise<GitHubAuthResult>>(async () => ({
        ok: false,
        status: 500,
        message: `Upstream echoed token ${canary}`,
      }))

      const result = await runSetup({
        argv: [],
        env: { DFD_GITHUB_TOKEN: canary },
        isTTY: false,
        promptToken: vi.fn(),
        store: fakeStore.store,
        verifyToken,
        logger,
      })

      expect(result.ok).toBe(false)
      expect(fakeStore.setSecret).not.toHaveBeenCalled()
      expect(stderrLines).toHaveLength(1)
      expect(stderrLines[0]).toContain(REDACTED)
      assertNoCanaryLeak(canary, stdoutLines, stderrLines, result)
    })

    it('redacts canary token when store.setSecret throws an error echoing the token', async () => {
      const canary = makeCanaryToken('EchoStoreErrCanary0123456789')
      const { logger, stdoutLines, stderrLines } = createCapturingLogger()
      const fakeStore = createFakeStore()
      fakeStore.setSecret.mockRejectedValue(new Error(`Keychain error storing ${canary}`))
      const verifyToken = vi.fn<(token: string) => Promise<GitHubAuthResult>>(async () => ({
        ok: true,
        login: 'alice',
        name: null,
      }))

      const result = await runSetup({
        argv: [],
        env: { DFD_GITHUB_TOKEN: canary },
        isTTY: false,
        promptToken: vi.fn(),
        store: fakeStore.store,
        verifyToken,
        logger,
      })

      expect(result.ok).toBe(false)
      expect(stderrLines).toHaveLength(1)
      expect(stderrLines[0]).toContain(REDACTED)
      assertNoCanaryLeak(canary, stdoutLines, stderrLines, result)
    })

    it('redacts canary token when store.getSecret or verifyToken throws in --verify mode', async () => {
      const canary = makeCanaryToken('EchoVerifyThrowCanary0123456789')
      const { logger, stdoutLines, stderrLines } = createCapturingLogger()
      const fakeStore = createFakeStore(canary)
      const verifyToken = vi.fn<(token: string) => Promise<GitHubAuthResult>>(async () => {
        throw new Error(`Unexpected crash with ${canary}`)
      })

      const result = await runSetup({
        argv: ['--verify'],
        env: {},
        isTTY: false,
        promptToken: vi.fn(),
        store: fakeStore.store,
        verifyToken,
        logger,
      })

      expect(result.ok).toBe(false)
      expect(stderrLines).toHaveLength(1)
      expect(stderrLines[0]).toContain(REDACTED)
      assertNoCanaryLeak(canary, stdoutLines, stderrLines, result)
    })

    it('catches promptToken errors (including non-Error throws) cleanly', async () => {
      const { logger, stdoutLines, stderrLines } = createCapturingLogger()
      const fakeStore = createFakeStore()
      const promptToken = vi.fn(async () => {
        throw 'Prompt cancelled by user.'
      })

      const result = await runSetup({
        argv: [],
        env: {},
        isTTY: true,
        promptToken,
        store: fakeStore.store,
        verifyToken: vi.fn(),
        logger,
      })

      expect(result).toEqual({ ok: false, message: 'Prompt cancelled by user.' })
      expect(stdoutLines).toEqual([])
      expect(stderrLines).toEqual(['Prompt cancelled by user.'])
    })
  })
})
