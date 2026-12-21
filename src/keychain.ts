import { Entry } from '@napi-rs/keyring'
import { redactSecrets } from './logger.js'

export const KEYCHAIN_SERVICE = 'dark-factory-desktop'
export const KEYCHAIN_ACCOUNT = 'github-token'

export interface SecretStore {
  getSecret(): Promise<string | null>
  setSecret(value: string): Promise<void>
  deleteSecret(): Promise<boolean>
}

export interface KeyringEntryLike {
  getPassword(): string | null | Promise<string | null>
  setPassword(password: string): void | Promise<void>
  deletePassword(): boolean | Promise<boolean>
}

export interface KeyringSecretStoreOptions {
  service?: string
  account?: string
  createEntry?: (service: string, account: string) => KeyringEntryLike
}

const MISSING_ENTRY_PATTERN =
  /\bno\s*entry\b|no matching entry|element not found|item could not be found|credential not found/i

function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isMissingEntryError(error: unknown): boolean {
  return MISSING_ENTRY_PATTERN.test(extractErrorMessage(error))
}

function formatKeychainError(action: string, error: unknown, secrets?: Iterable<string>): Error {
  const safeMessage = redactSecrets(extractErrorMessage(error), secrets)
  return new Error(`Failed to ${action} OS keychain: ${safeMessage}`)
}

export function createKeyringSecretStore(options: KeyringSecretStoreOptions = {}): SecretStore {
  const service = options.service ?? KEYCHAIN_SERVICE
  const account = options.account ?? KEYCHAIN_ACCOUNT
  const createEntry =
    options.createEntry ?? ((svc: string, acct: string): KeyringEntryLike => new Entry(svc, acct))

  let entry: KeyringEntryLike | undefined
  const getEntry = (): KeyringEntryLike => {
    entry ??= createEntry(service, account)
    return entry
  }

  return {
    async getSecret(): Promise<string | null> {
      try {
        const value = await getEntry().getPassword()
        if (value === null || value === undefined || value.length === 0) {
          return null
        }
        return value
      } catch (error) {
        if (isMissingEntryError(error)) {
          return null
        }
        throw formatKeychainError('read from', error)
      }
    },

    async setSecret(value: string): Promise<void> {
      const trimmed = value.trim()
      if (trimmed.length === 0) {
        throw new Error('GitHub token must be a non-empty string.')
      }

      try {
        await getEntry().setPassword(trimmed)
      } catch (error) {
        throw formatKeychainError('write to', error, [value, trimmed])
      }
    },

    async deleteSecret(): Promise<boolean> {
      try {
        return Boolean(await getEntry().deletePassword())
      } catch (error) {
        if (isMissingEntryError(error)) {
          return false
        }
        throw formatKeychainError('delete from', error)
      }
    },
  }
}
