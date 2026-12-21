import type { GitHubAuthResult } from './github-auth.js'
import type { SecretStore } from './keychain.js'
import { redactSecrets, type SafeLogger } from './logger.js'

export type SetupResult =
  { ok: true; login: string; mode: 'store' | 'verify' } | { ok: false; message: string }

export interface RunSetupOptions {
  argv: readonly string[]
  env: NodeJS.ProcessEnv
  isTTY: boolean
  promptToken: () => Promise<string>
  store: SecretStore
  verifyToken: (token: string) => Promise<GitHubAuthResult>
  logger: SafeLogger
}

function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function runSetup(options: RunSetupOptions): Promise<SetupResult> {
  const knownSecrets: string[] = []
  const registerSecret = (secret: string): void => {
    if (secret.length > 0) {
      knownSecrets.push(secret)
      options.logger.addSecret(secret)
    }
  }

  const fail = (rawMessage: string): SetupResult => {
    const safeMessage = redactSecrets(rawMessage, knownSecrets)
    options.logger.error(safeMessage)
    return { ok: false, message: safeMessage }
  }

  const verifyOnly = options.argv.includes('--verify')

  try {
    if (verifyOnly) {
      const stored = await options.store.getSecret()
      if (!stored?.trim()) {
        return fail('No GitHub token found in OS keychain. Run "npm run setup" to store one.')
      }

      registerSecret(stored)
      registerSecret(stored.trim())

      const auth = await options.verifyToken(stored)
      if (!auth.ok) {
        return fail(`GitHub token verification failed: ${auth.message}`)
      }

      options.logger.info(`Authenticated as @${auth.login} (token verified from OS keychain).`)
      return { ok: true, login: auth.login, mode: 'verify' }
    }

    const rawEnvToken = options.env.DFD_GITHUB_TOKEN ?? ''
    const envToken = rawEnvToken.trim()

    let token: string
    if (envToken.length > 0) {
      registerSecret(rawEnvToken)
      token = envToken
    } else if (options.isTTY) {
      const prompted = await options.promptToken()
      registerSecret(prompted)
      token = prompted.trim()
    } else {
      return fail(
        'No GitHub token provided. Set DFD_GITHUB_TOKEN or run "npm run setup" interactively in a terminal.',
      )
    }

    if (token.length === 0) {
      return fail('GitHub token cannot be empty.')
    }

    registerSecret(token)

    const auth = await options.verifyToken(token)
    if (!auth.ok) {
      return fail(`GitHub token verification failed: ${auth.message}`)
    }

    await options.store.setSecret(token)
    options.logger.info(`Authenticated as @${auth.login}. GitHub token saved to OS keychain.`)
    return { ok: true, login: auth.login, mode: 'store' }
  } catch (error) {
    return fail(extractErrorMessage(error))
  }
}
