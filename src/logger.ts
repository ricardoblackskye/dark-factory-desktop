export const REDACTED = '[REDACTED]'

const GITHUB_TOKEN_PATTERN = /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{10,}\b/g

export interface SafeLogger {
  info(message: string): void
  error(message: string): void
  addSecret(secret: string): void
}

export interface SafeLoggerOptions {
  writeInfo?: (line: string) => void
  writeError?: (line: string) => void
  secrets?: Iterable<string>
}

export function redactSecrets(text: string, secrets?: Iterable<string>): string {
  const uniqueSecrets = new Set<string>()
  for (const secret of secrets ?? []) {
    if (secret.length > 0) {
      uniqueSecrets.add(secret)
    }
  }

  const orderedSecrets = [...uniqueSecrets].sort((a, b) => b.length - a.length)

  let output = text
  for (const secret of orderedSecrets) {
    output = output.split(secret).join(REDACTED)
  }

  return output.replace(GITHUB_TOKEN_PATTERN, REDACTED)
}

export function createSafeLogger(options: SafeLoggerOptions = {}): SafeLogger {
  const registeredSecrets = new Set<string>()
  const writeInfo = options.writeInfo ?? ((line: string) => console.log(line))
  const writeError = options.writeError ?? ((line: string) => console.error(line))

  const addSecret = (secret: string): void => {
    if (secret.length > 0) {
      registeredSecrets.add(secret)
    }
  }

  for (const secret of options.secrets ?? []) {
    addSecret(secret)
  }

  return {
    info(message: string): void {
      writeInfo(redactSecrets(message, registeredSecrets))
    },
    error(message: string): void {
      writeError(redactSecrets(message, registeredSecrets))
    },
    addSecret,
  }
}
