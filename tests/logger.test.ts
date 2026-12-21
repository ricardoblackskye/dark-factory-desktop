import { describe, expect, it, vi } from 'vitest'
import { createSafeLogger, REDACTED, redactSecrets } from '../src/logger.js'

function makeSyntheticToken(prefix: string, suffix = 'SyntheticCanaryToken0123456789'): string {
  return [prefix, suffix].join('_')
}

describe('REDACTED', () => {
  it('exposes the standard redaction marker', () => {
    expect(REDACTED).toBe('[REDACTED]')
  })
})

describe('redactSecrets', () => {
  it('passes plain messages through unchanged', () => {
    expect(redactSecrets('Starting dark-factory desktop')).toBe('Starting dark-factory desktop')
    expect(redactSecrets('Status: ready', [])).toBe('Status: ready')
  })

  it('replaces registered secrets including multiple occurrences', () => {
    const secret = 'my-secret-value'
    const result = redactSecrets(`first=${secret} second=${secret}`, [secret])

    expect(result).toBe(`first=${REDACTED} second=${REDACTED}`)
    expect(result).not.toContain(secret)
  })

  it('safely redacts secrets containing regex metacharacters', () => {
    const regexSecret = String.raw`a.b+c*d?e(f)[g]^$|h\i`
    const result = redactSecrets(`payload=${regexSecret}!`, [regexSecret])

    expect(result).toBe(`payload=${REDACTED}!`)
    expect(result).not.toContain(regexSecret)
  })

  it('ignores empty secrets without corrupting messages', () => {
    expect(redactSecrets('hello world', ['', 'world', ''])).toBe(`hello ${REDACTED}`)
    expect(redactSecrets('unchanged', [''])).toBe('unchanged')
  })

  it('applies longest-first ordering when one secret is a substring of another', () => {
    const shortSecret = 'secret-part'
    const longSecret = 'secret-part-extended'
    const result = redactSecrets(`token=${longSecret}`, [shortSecret, longSecret, shortSecret])

    expect(result).toBe(`token=${REDACTED}`)
    expect(result).not.toContain('extended')
  })

  it.each(['ghp', 'gho', 'ghu', 'ghs', 'ghr', 'github_pat'])(
    'automatically redacts unregistered %s token patterns',
    (prefix) => {
      const token = makeSyntheticToken(prefix)
      const result = redactSecrets(`Authorization: Bearer ${token} failed`, [])

      expect(result).toBe(`Authorization: Bearer ${REDACTED} failed`)
      expect(result).not.toContain(token)
    },
  )

  it('leaves short non-token strings with matching prefix untouched', () => {
    const shortValue = makeSyntheticToken('ghp', 'tooShort')
    expect(redactSecrets(`label=${shortValue}`)).toBe(`label=${shortValue}`)
  })
})

describe('createSafeLogger', () => {
  it('redacts initial secrets on both info and error', () => {
    const token = makeSyntheticToken('ghp')
    const customSecret = 'custom-api-key-999'
    const infoLines: string[] = []
    const errorLines: string[] = []

    const logger = createSafeLogger({
      secrets: [token, customSecret, ''],
      writeInfo: (line) => infoLines.push(line),
      writeError: (line) => errorLines.push(line),
    })

    logger.info(`Authenticated with ${token} and ${customSecret}`)
    logger.error(`Request failed using ${customSecret} (${token})`)

    expect(infoLines).toEqual([`Authenticated with ${REDACTED} and ${REDACTED}`])
    expect(errorLines).toEqual([`Request failed using ${REDACTED} (${REDACTED})`])
    expect(infoLines[0]).not.toContain(token)
    expect(infoLines[0]).not.toContain(customSecret)
    expect(errorLines[0]).not.toContain(token)
    expect(errorLines[0]).not.toContain(customSecret)
  })

  it('redacts secrets added later via addSecret and ignores empty strings', () => {
    const infoLines: string[] = []
    const errorLines: string[] = []
    const logger = createSafeLogger({
      writeInfo: (line) => infoLines.push(line),
      writeError: (line) => errorLines.push(line),
    })

    const addedSecret = 'dynamically-added-secret'
    logger.addSecret('')
    logger.addSecret(addedSecret)

    logger.info(`token=${addedSecret}`)
    logger.error(`error with ${addedSecret}`)

    expect(infoLines).toEqual([`token=${REDACTED}`])
    expect(errorLines).toEqual([`error with ${REDACTED}`])
    expect(infoLines[0]).not.toContain(addedSecret)
    expect(errorLines[0]).not.toContain(addedSecret)
  })

  it('automatically redacts unregistered GitHub tokens in info and error', () => {
    const token = makeSyntheticToken('github_pat', 'SyntheticFineGrainedToken0123')
    const infoLines: string[] = []
    const errorLines: string[] = []
    const logger = createSafeLogger({
      writeInfo: (line) => infoLines.push(line),
      writeError: (line) => errorLines.push(line),
    })

    logger.info(`header=${token}`)
    logger.error(`rejected ${token}`)

    expect(infoLines).toEqual([`header=${REDACTED}`])
    expect(errorLines).toEqual([`rejected ${REDACTED}`])
    expect(infoLines[0]).not.toContain(token)
    expect(errorLines[0]).not.toContain(token)
  })

  it('defaults to console.log and console.error when writers are omitted', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      const secret = 'console-secret-123'
      const logger = createSafeLogger({ secrets: [secret] })

      logger.info(`info ${secret}`)
      logger.error(`error ${secret}`)

      expect(logSpy).toHaveBeenCalledTimes(1)
      expect(logSpy).toHaveBeenCalledWith(`info ${REDACTED}`)
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(errorSpy).toHaveBeenCalledWith(`error ${REDACTED}`)
    } finally {
      vi.restoreAllMocks()
    }
  })
})
