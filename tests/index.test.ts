import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { APP_NAME, APP_VERSION, describeApp } from '../src/index.js'

describe('app identity', () => {
  it('names the application', () => {
    expect(APP_NAME).toBe('dark-factory-desktop')
  })

  it('keeps APP_VERSION in step with package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string
    }

    expect(APP_VERSION).toBe(pkg.version)
  })

  it('describes the app as name and version', () => {
    expect(describeApp()).toBe(`${APP_NAME} ${APP_VERSION}`)
  })
})
