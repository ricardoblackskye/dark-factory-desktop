import { describe, expect, it, vi } from 'vitest'
import {
  createKeyringSecretStore,
  KEYCHAIN_ACCOUNT,
  KEYCHAIN_SERVICE,
  type KeyringEntryLike,
} from '../src/keychain.js'
import { REDACTED } from '../src/logger.js'

function makeSyntheticToken(suffix = 'SyntheticKeychainToken012345'): string {
  return ['ghp', suffix].join('_')
}

function createFakeEntry(initialValue: string | null = null): {
  entry: KeyringEntryLike
  getPassword: ReturnType<typeof vi.fn<() => string | null>>
  setPassword: ReturnType<typeof vi.fn<(password: string) => void>>
  deletePassword: ReturnType<typeof vi.fn<() => boolean>>
} {
  let stored: string | null = initialValue

  const getPassword = vi.fn<() => string | null>(() => stored)
  const setPassword = vi.fn<(password: string) => void>((password: string) => {
    stored = password
  })
  const deletePassword = vi.fn<() => boolean>(() => {
    if (stored === null) {
      return false
    }
    stored = null
    return true
  })

  return {
    entry: {
      getPassword,
      setPassword,
      deletePassword,
    },
    getPassword,
    setPassword,
    deletePassword,
  }
}

describe('keychain constants', () => {
  it('exports default service and account names', () => {
    expect(KEYCHAIN_SERVICE).toBe('dark-factory-desktop')
    expect(KEYCHAIN_ACCOUNT).toBe('github-token')
  })
})

describe('createKeyringSecretStore', () => {
  it('passes default service and account to createEntry lazily on first use', async () => {
    const fake = createFakeEntry()
    const createEntry = vi.fn(() => fake.entry)

    const store = createKeyringSecretStore({ createEntry })
    expect(createEntry).not.toHaveBeenCalled()

    await expect(store.getSecret()).resolves.toBeNull()
    expect(createEntry).toHaveBeenCalledTimes(1)
    expect(createEntry).toHaveBeenCalledWith(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)

    await store.getSecret()
    expect(createEntry).toHaveBeenCalledTimes(1)
  })

  it('supports custom service and account overrides', async () => {
    const fake = createFakeEntry()
    const createEntry = vi.fn(() => fake.entry)

    const store = createKeyringSecretStore({
      service: 'custom-service',
      account: 'custom-account',
      createEntry,
    })

    await store.getSecret()
    expect(createEntry).toHaveBeenCalledWith('custom-service', 'custom-account')
  })

  it('stores trimmed token via setSecret and reads it back via getSecret', async () => {
    const fake = createFakeEntry()
    const token = makeSyntheticToken()
    const store = createKeyringSecretStore({
      createEntry: () => fake.entry,
    })

    await store.setSecret(`  ${token}\n`)

    expect(fake.setPassword).toHaveBeenCalledTimes(1)
    expect(fake.setPassword).toHaveBeenCalledWith(token)
    await expect(store.getSecret()).resolves.toBe(token)
  })

  it('returns null from getSecret when entry returns null or empty string', async () => {
    const fakeNull = createFakeEntry(null)
    const nullStore = createKeyringSecretStore({ createEntry: () => fakeNull.entry })
    await expect(nullStore.getSecret()).resolves.toBeNull()

    const fakeEmpty = createFakeEntry('')
    const emptyStore = createKeyringSecretStore({ createEntry: () => fakeEmpty.entry })
    await expect(emptyStore.getSecret()).resolves.toBeNull()
  })

  it.each([
    'NoEntry',
    'No matching entry found in secure storage',
    'Element not found',
    'Credential not found',
  ])('returns null from getSecret when keyring throws missing-entry error: %s', async (message) => {
    const fake = createFakeEntry()
    fake.getPassword.mockImplementation(() => {
      throw new Error(message)
    })
    const store = createKeyringSecretStore({ createEntry: () => fake.entry })

    await expect(store.getSecret()).resolves.toBeNull()
  })

  it('re-throws unexpected keyring errors from getSecret with secrets redacted', async () => {
    const token = makeSyntheticToken('LeakInReadError0123456789')
    const fake = createFakeEntry()
    fake.getPassword.mockImplementation(() => {
      throw new Error(`Keyring locked while reading ${token}`)
    })
    const store = createKeyringSecretStore({ createEntry: () => fake.entry })

    let caught: unknown
    try {
      await store.getSecret()
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    const message = (caught as Error).message
    expect(message).toContain('Keyring locked')
    expect(message).toContain(REDACTED)
    expect(message).not.toContain(token)
  })

  it('re-throws non-entry errors containing "not found" from getSecret', async () => {
    const fake = createFakeEntry()
    fake.getPassword.mockImplementation(() => {
      throw new Error('Secret Service daemon not found')
    })
    const store = createKeyringSecretStore({ createEntry: () => fake.entry })

    await expect(store.getSecret()).rejects.toThrow(
      'Failed to read from OS keychain: Secret Service daemon not found',
    )
  })

  it.each(['', '   ', '\t\n  '])(
    'rejects empty or whitespace-only token in setSecret without touching keyring',
    async (badToken) => {
      const fake = createFakeEntry()
      const createEntry = vi.fn(() => fake.entry)
      const store = createKeyringSecretStore({ createEntry })

      await expect(store.setSecret(badToken)).rejects.toThrow(
        'GitHub token must be a non-empty string.',
      )
      expect(fake.setPassword).not.toHaveBeenCalled()
      expect(createEntry).not.toHaveBeenCalled()
    },
  )

  it('redacts token if underlying keyring throws an error containing the token in setSecret', async () => {
    const token = makeSyntheticToken('LeakInWriteError0123456789')
    const rawValue = `  ${token}  `
    const fake = createFakeEntry()
    fake.setPassword.mockImplementation(() => {
      throw new Error(`Failed to persist credential ${token} (raw=${rawValue})`)
    })
    const store = createKeyringSecretStore({ createEntry: () => fake.entry })

    let caught: unknown
    try {
      await store.setSecret(rawValue)
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    const message = (caught as Error).message
    expect(message).toContain(REDACTED)
    expect(message).not.toContain(token)
  })

  it('redacts non-Error thrown values containing the token in setSecret', async () => {
    const token = makeSyntheticToken('NonErrorThrow0123456789')
    const fake = createFakeEntry()
    fake.setPassword.mockImplementation(() => {
      throw `raw failure with ${token}`
    })
    const store = createKeyringSecretStore({ createEntry: () => fake.entry })

    let caught: unknown
    try {
      await store.setSecret(token)
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    const message = (caught as Error).message
    expect(message).toContain(REDACTED)
    expect(message).not.toContain(token)
  })

  it('deletes an existing secret and returns true, then false when already absent', async () => {
    const token = makeSyntheticToken()
    const fake = createFakeEntry(token)
    const store = createKeyringSecretStore({ createEntry: () => fake.entry })

    await expect(store.deleteSecret()).resolves.toBe(true)
    expect(fake.deletePassword).toHaveBeenCalledTimes(1)
    await expect(store.getSecret()).resolves.toBeNull()

    await expect(store.deleteSecret()).resolves.toBe(false)
    expect(fake.deletePassword).toHaveBeenCalledTimes(2)
  })

  it.each([
    'NoEntry',
    'No matching entry found',
    'Element not found',
    'Item could not be found',
    'Credential not found',
  ])(
    'returns false from deleteSecret when keyring throws missing-entry error: %s',
    async (message) => {
      const fake = createFakeEntry()
      fake.deletePassword.mockImplementation(() => {
        throw new Error(message)
      })
      const store = createKeyringSecretStore({ createEntry: () => fake.entry })

      await expect(store.deleteSecret()).resolves.toBe(false)
    },
  )

  it('re-throws non-entry errors containing "not found" from deleteSecret', async () => {
    const fake = createFakeEntry()
    fake.deletePassword.mockImplementation(() => {
      throw new Error('Secret Service daemon not found')
    })
    const store = createKeyringSecretStore({ createEntry: () => fake.entry })

    await expect(store.deleteSecret()).rejects.toThrow(
      'Failed to delete from OS keychain: Secret Service daemon not found',
    )
  })

  it('re-throws unexpected keyring errors from deleteSecret with secrets redacted', async () => {
    const token = makeSyntheticToken('LeakInDeleteError0123456789')
    const fake = createFakeEntry()
    fake.deletePassword.mockImplementation(() => {
      throw new Error(`Access denied deleting ${token}`)
    })
    const store = createKeyringSecretStore({ createEntry: () => fake.entry })

    let caught: unknown
    try {
      await store.deleteSecret()
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    const message = (caught as Error).message
    expect(message).toContain('Access denied deleting')
    expect(message).toContain(REDACTED)
    expect(message).not.toContain(token)
  })
})
