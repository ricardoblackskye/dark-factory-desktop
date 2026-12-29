import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url))
const ADR_DIR = path.join(ROOT_DIR, 'docs', 'adr')
const ADR_FILE_PATTERN = /^\d{4}-.+\.md$/

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(ROOT_DIR, relativePath), 'utf8')
}

function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.split(/\r?\n/)
  const kept: string[] = []
  let activeFence: string | null = null

  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (activeFence === null) {
        activeFence = marker
        continue
      }
      if (activeFence === marker) {
        activeFence = null
        continue
      }
    }

    if (activeFence === null) {
      kept.push(line)
    }
  }

  return kept.join('\n')
}

function extractMarkdownTargets(markdown: string): string[] {
  const stripped = stripFencedCodeBlocks(markdown)
  const targets: string[] = []
  const linkPattern = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g

  for (const match of stripped.matchAll(linkPattern)) {
    const rawTarget = match[1].trim().replace(/^<|>$/g, '')
    if (rawTarget.length > 0) {
      targets.push(rawTarget)
    }
  }

  return targets
}

function toGitHubHeadingSlug(headingText: string): string {
  return headingText
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9 -]/g, '')
    .replace(/ /g, '-')
}

function extractHeadingSlugs(markdown: string): Set<string> {
  const stripped = stripFencedCodeBlocks(markdown)
  const slugs = new Set<string>()
  const counts = new Map<string, number>()

  for (const line of stripped.split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+?)\s*#*$/.exec(line)
    if (!match) {
      continue
    }

    const baseSlug = toGitHubHeadingSlug(match[1])
    const seen = counts.get(baseSlug) ?? 0
    counts.set(baseSlug, seen + 1)
    slugs.add(seen === 0 ? baseSlug : `${baseSlug}-${seen}`)
  }

  return slugs
}

describe('ADR index and files', () => {
  it('contains at least 5 ADRs covering 0001 through 0005', () => {
    const adrFiles = readdirSync(ADR_DIR)
      .filter((file) => ADR_FILE_PATTERN.test(file))
      .sort()

    expect(adrFiles.length).toBeGreaterThanOrEqual(5)

    for (const num of ['0001', '0002', '0003', '0004', '0005']) {
      expect(
        adrFiles.some((file) => file.startsWith(`${num}-`)),
        `Expected ADR ${num} to exist in docs/adr/`,
      ).toBe(true)
    }
  })

  it('links every NNNN-*.md file in docs/adr/README.md and resolves every .md link on disk', () => {
    const adrFiles = readdirSync(ADR_DIR)
      .filter((file) => ADR_FILE_PATTERN.test(file))
      .sort()
    const indexContent = readRepoFile('docs/adr/README.md')
    const mdTargets = extractMarkdownTargets(indexContent)
      .map((target) => target.split('#')[0])
      .filter((target) => target.endsWith('.md'))

    const linkedSet = new Set(mdTargets)

    for (const adrFile of adrFiles) {
      expect(linkedSet.has(adrFile), `Expected docs/adr/README.md to link ${adrFile}`).toBe(true)
    }

    for (const target of mdTargets) {
      const resolved = path.resolve(ADR_DIR, target)
      expect(
        existsSync(resolved),
        `Expected linked ADR file "${target}" in docs/adr/README.md to exist on disk`,
      ).toBe(true)
    }
  })
})

describe('runbook and core docs structure', () => {
  it('has docs/runbook.md on disk and linked from README.md', () => {
    const runbookPath = path.join(ROOT_DIR, 'docs', 'runbook.md')
    expect(existsSync(runbookPath)).toBe(true)

    const readme = readRepoFile('README.md')
    const readmeTargets = extractMarkdownTargets(readme).map((target) => target.split('#')[0])
    expect(readmeTargets).toContain('docs/runbook.md')
  })

  it('documents quick-start command, screenshot, and boundary in README.md', () => {
    const readme = readRepoFile('README.md')

    expect(readme).toContain('npm install && npm run setup && npm run build && npm start')
    expect(readme).toContain('docs/screenshots/control-panel.png')

    const boundaryHeading = /^## The boundary\r?$/m.exec(readme)
    expect(boundaryHeading, 'Expected README.md to contain "## The boundary"').not.toBeNull()
    const afterHeading = readme.slice(
      (boundaryHeading?.index ?? 0) + (boundaryHeading?.[0].length ?? 0),
    )
    const nextHeadingIndex = afterHeading.search(/\r?\n## /)
    const boundarySection =
      nextHeadingIndex === -1 ? afterHeading : afterHeading.slice(0, nextHeadingIndex)
    expect(boundarySection).toContain('agent-eve')
  })

  it('documents event flow, state store file, and all 5 ADRs in ARCHITECTURE.md', () => {
    const architecture = readRepoFile('ARCHITECTURE.md')

    expect(architecture).toContain('## Event flow')
    expect(architecture).toContain('dark-factory-desktop.state.json')

    const targets = extractMarkdownTargets(architecture).map((target) => target.split('#')[0])
    for (const num of ['0001', '0002', '0003', '0004', '0005']) {
      expect(
        targets.some((target) => target.startsWith(`docs/adr/${num}-`) && target.endsWith('.md')),
        `Expected ARCHITECTURE.md to link ADR ${num}`,
      ).toBe(true)
    }
  })

  it('documents createFakeGitHubServer and createFakeFactorySpawn in TESTING.md', () => {
    const testing = readRepoFile('TESTING.md')

    expect(testing).toContain('createFakeGitHubServer')
    expect(testing).toContain('createFakeFactorySpawn')
  })
})

describe('internal Markdown links and anchors', () => {
  it('resolves every relative Markdown link, image, and heading anchor', () => {
    const coreFiles = ['README.md', 'ARCHITECTURE.md', 'TESTING.md', 'releasenotes.md'].map(
      (file) => path.join(ROOT_DIR, file),
    )

    const runbookPath = path.join(ROOT_DIR, 'docs', 'runbook.md')
    if (existsSync(runbookPath)) {
      coreFiles.push(runbookPath)
    }

    const adrFiles = readdirSync(ADR_DIR)
      .filter((file) => file.endsWith('.md'))
      .sort()
      .map((file) => path.join(ADR_DIR, file))

    const filesToScan = [...coreFiles, ...adrFiles]
    const headingCache = new Map<string, Set<string>>()

    const getSlugsForFile = (filePath: string): Set<string> => {
      let cached = headingCache.get(filePath)
      if (!cached) {
        cached = extractHeadingSlugs(readFileSync(filePath, 'utf8'))
        headingCache.set(filePath, cached)
      }
      return cached
    }

    const broken: string[] = []

    for (const sourceFile of filesToScan) {
      const content = readFileSync(sourceFile, 'utf8')
      const targets = extractMarkdownTargets(content)
      const relSource = path.relative(ROOT_DIR, sourceFile).replace(/\\/g, '/')

      for (const target of targets) {
        if (
          target.startsWith('http://') ||
          target.startsWith('https://') ||
          target.startsWith('mailto:')
        ) {
          continue
        }

        const hashIndex = target.indexOf('#')
        const filePart = hashIndex === -1 ? target : target.slice(0, hashIndex)
        const anchor = hashIndex === -1 ? undefined : target.slice(hashIndex + 1)

        const resolvedPath =
          filePart.length === 0 ? sourceFile : path.resolve(path.dirname(sourceFile), filePart)

        if (!existsSync(resolvedPath)) {
          broken.push(`${relSource}: missing target "${target}"`)
          continue
        }

        if (anchor && resolvedPath.endsWith('.md')) {
          const slugs = getSlugsForFile(resolvedPath)
          if (!slugs.has(anchor)) {
            broken.push(`${relSource}: missing anchor "#${anchor}" in "${target}"`)
          }
        }
      }
    }

    expect(broken).toEqual([])
  })
})
