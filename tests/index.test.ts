import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { APP_NAME, APP_VERSION, describeApp } from '../src/index.js'

const EXCLUDED_SRC_FILES = new Set(['cli.ts', 'main.ts', 'setup-cli.ts', 'source.ts'])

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

describe('test mirror structure', () => {
  it('has a matching tests/<name>.test.ts file for every unit-tested src/<name>.ts module', () => {
    const srcDir = fileURLToPath(new URL('../src', import.meta.url))
    const testsDir = fileURLToPath(new URL('.', import.meta.url))

    const moduleFiles = readdirSync(srcDir)
      .filter((file) => file.endsWith('.ts') && !EXCLUDED_SRC_FILES.has(file))
      .sort()

    expect(moduleFiles.length).toBeGreaterThan(0)

    const missingTests: string[] = []
    for (const file of moduleFiles) {
      const expectedTestFile = `${file.slice(0, -'.ts'.length)}.test.ts`
      if (!existsSync(path.join(testsDir, expectedTestFile))) {
        missingTests.push(`tests/${expectedTestFile} (for src/${file})`)
      }
    }

    expect(missingTests).toEqual([])
  })
})
