import { APP_VERSION } from './index.js'
import { redactSecrets } from './logger.js'

export const DEFAULT_GITHUB_API_URL = 'https://api.github.com'

export type GitHubAuthResult =
  { ok: true; login: string; name: string | null } | { ok: false; status?: number; message: string }

export interface VerifyGitHubTokenOptions {
  fetchImpl?: typeof fetch
  apiBaseUrl?: string
}

function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readErrorDetail(response: Response): Promise<string> {
  try {
    const rawText = (await response.text()).trim()
    if (rawText.length === 0) {
      return ''
    }
    try {
      const parsed = JSON.parse(rawText) as { message?: unknown }
      if (typeof parsed?.message === 'string' && parsed.message.trim().length > 0) {
        return parsed.message.trim()
      }
      return rawText
    } catch {
      return rawText
    }
  } catch {
    return ''
  }
}

export async function verifyGitHubToken(
  token: string,
  options: VerifyGitHubTokenOptions = {},
): Promise<GitHubAuthResult> {
  const trimmed = token.trim()
  if (trimmed.length === 0) {
    return { ok: false, message: 'GitHub token is empty.' }
  }

  const secrets = [token, trimmed]
  const baseUrl = (options.apiBaseUrl ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, '')
  const fetchImpl = options.fetchImpl ?? fetch

  let response: Response
  try {
    response = await fetchImpl(`${baseUrl}/user`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${trimmed}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': `dark-factory-desktop/${APP_VERSION}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
    })
  } catch (error) {
    return {
      ok: false,
      message: redactSecrets(`Failed to reach GitHub API: ${extractErrorMessage(error)}`, secrets),
    }
  }

  if (response.ok) {
    let payload: unknown
    try {
      payload = await response.json()
    } catch (error) {
      return {
        ok: false,
        status: response.status,
        message: redactSecrets(
          `GitHub API returned invalid JSON: ${extractErrorMessage(error)}`,
          secrets,
        ),
      }
    }

    const record = payload as { login?: unknown; name?: unknown } | null
    const login = typeof record?.login === 'string' ? record.login.trim() : ''
    if (login.length === 0) {
      return {
        ok: false,
        status: response.status,
        message: redactSecrets('GitHub API response is missing a valid user login.', secrets),
      }
    }

    const name = typeof record?.name === 'string' ? record.name : null
    return { ok: true, login, name }
  }

  if (response.status === 401) {
    return {
      ok: false,
      status: 401,
      message:
        'GitHub rejected the token (401 Unauthorized). Check that your PAT is valid and not expired.',
    }
  }

  if (response.status === 403) {
    return {
      ok: false,
      status: 403,
      message: 'GitHub denied access (403 Forbidden). Check token permissions or rate limits.',
    }
  }

  const detail = await readErrorDetail(response)
  const baseMessage = `GitHub API returned HTTP ${response.status}.`
  const fullMessage = detail.length > 0 ? `${baseMessage} ${detail}` : baseMessage

  return {
    ok: false,
    status: response.status,
    message: redactSecrets(fullMessage, secrets),
  }
}
