import { describe, expect, it } from 'vitest'
import {
  buildLoginItemQuery,
  buildLoginItemSettings,
  buildTrayMenuDescriptors,
  escapeHtml,
  isLoginItemSupported,
  parseSmokeFlags,
  renderSettingsHtml,
} from '../src/shell.js'

describe('escapeHtml', () => {
  it('escapes all HTML special characters', () => {
    expect(escapeHtml(`<script>alert("x" & 'y')</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;',
    )
  })

  it('returns plain strings unchanged', () => {
    expect(escapeHtml('Dark Factory Desktop 0.1.0')).toBe('Dark Factory Desktop 0.1.0')
  })
})

describe('isLoginItemSupported', () => {
  it('returns true on Windows and macOS', () => {
    expect(isLoginItemSupported('win32')).toBe(true)
    expect(isLoginItemSupported('darwin')).toBe(true)
  })

  it('returns false on Linux and other platforms', () => {
    expect(isLoginItemSupported('linux')).toBe(false)
    expect(isLoginItemSupported('freebsd')).toBe(false)
  })
})

describe('buildLoginItemQuery and buildLoginItemSettings', () => {
  const baseOptions = {
    execPath: 'C:\\Program Files\\Electron\\electron.exe',
    appPath: 'C:\\Dev\\dark-factory-desktop',
  }

  it('includes path and args on unpackaged Windows', () => {
    const query = buildLoginItemQuery({
      ...baseOptions,
      platform: 'win32',
      isPackaged: false,
    })

    expect(query).toEqual({
      path: baseOptions.execPath,
      args: [baseOptions.appPath],
    })

    expect(
      buildLoginItemSettings({
        ...baseOptions,
        platform: 'win32',
        isPackaged: false,
        openAtLogin: true,
      }),
    ).toEqual({
      openAtLogin: true,
      path: baseOptions.execPath,
      args: [baseOptions.appPath],
    })

    expect(
      buildLoginItemSettings({
        ...baseOptions,
        platform: 'win32',
        isPackaged: false,
        openAtLogin: false,
      }),
    ).toEqual({
      openAtLogin: false,
      path: baseOptions.execPath,
      args: [baseOptions.appPath],
    })
  })

  it('omits path and args on packaged Windows', () => {
    const query = buildLoginItemQuery({
      ...baseOptions,
      platform: 'win32',
      isPackaged: true,
    })

    expect(query).toEqual({})

    expect(
      buildLoginItemSettings({
        ...baseOptions,
        platform: 'win32',
        isPackaged: true,
        openAtLogin: true,
      }),
    ).toEqual({ openAtLogin: true })
  })

  it('omits path and args on unpackaged macOS', () => {
    const query = buildLoginItemQuery({
      ...baseOptions,
      platform: 'darwin',
      isPackaged: false,
    })

    expect(query).toEqual({})

    expect(
      buildLoginItemSettings({
        ...baseOptions,
        platform: 'darwin',
        isPackaged: false,
        openAtLogin: false,
      }),
    ).toEqual({ openAtLogin: false })
  })
})

describe('buildTrayMenuDescriptors', () => {
  it('builds descriptors in exact order when login item is supported and enabled', () => {
    const descriptors = buildTrayMenuDescriptors({
      appLabel: 'Dark Factory Desktop',
      openAtLogin: true,
      loginItemSupported: true,
    })

    expect(descriptors).toEqual([
      { type: 'normal', label: 'Dark Factory Desktop', enabled: false },
      { type: 'separator' },
      {
        type: 'checkbox',
        id: 'open-at-login',
        label: 'Start at login',
        checked: true,
        enabled: true,
      },
      { type: 'normal', id: 'settings', label: 'Settings…' },
      { type: 'separator' },
      { type: 'normal', id: 'quit', label: 'Quit' },
    ])
  })

  it('marks checkbox unchecked when login item is supported and disabled', () => {
    const descriptors = buildTrayMenuDescriptors({
      appLabel: 'Dark Factory Desktop',
      openAtLogin: false,
      loginItemSupported: true,
    })

    expect(descriptors[2]).toEqual({
      type: 'checkbox',
      id: 'open-at-login',
      label: 'Start at login',
      checked: false,
      enabled: true,
    })
  })

  it('forces checkbox unchecked and disabled when login item is unsupported', () => {
    const descriptors = buildTrayMenuDescriptors({
      appLabel: 'Dark Factory Desktop',
      openAtLogin: true,
      loginItemSupported: false,
    })

    expect(descriptors[2]).toEqual({
      type: 'checkbox',
      id: 'open-at-login',
      label: 'Start at login',
      checked: false,
      enabled: false,
    })
  })
})

describe('renderSettingsHtml', () => {
  it('renders an HTML5 document with escaped label and version and Enabled status', () => {
    const html = renderSettingsHtml({
      appLabel: 'Dark <Factory> & "Desktop"',
      version: `0.1.0-'beta'`,
      openAtLogin: true,
      loginItemSupported: true,
    })

    expect(html.toLowerCase().startsWith('<!doctype html>')).toBe(true)
    expect(html).toContain('<title>Dark &lt;Factory&gt; &amp; &quot;Desktop&quot;</title>')
    expect(html).toContain('Dark &lt;Factory&gt; &amp; &quot;Desktop&quot;')
    expect(html).toContain('0.1.0-&#39;beta&#39;')
    expect(html).not.toContain('<Factory>')
    expect(html).toContain('Enabled')
  })

  it('renders Disabled when login item is supported and disabled', () => {
    const html = renderSettingsHtml({
      appLabel: 'Dark Factory Desktop',
      version: '0.1.0',
      openAtLogin: false,
      loginItemSupported: true,
    })

    expect(html).toContain('Disabled')
  })

  it('renders Unsupported on Linux when login item is not supported', () => {
    const html = renderSettingsHtml({
      appLabel: 'Dark Factory Desktop',
      version: '0.1.0',
      openAtLogin: true,
      loginItemSupported: false,
    })

    expect(html).toContain('Unsupported on Linux')
  })
})

describe('parseSmokeFlags', () => {
  it('detects --smoke when present', () => {
    expect(parseSmokeFlags(['electron', '.', '--smoke'])).toEqual({ smoke: true })
  })

  it('returns false when --smoke is absent', () => {
    expect(parseSmokeFlags(['electron', '.'])).toEqual({ smoke: false })
  })

  it('returns false for empty argv', () => {
    expect(parseSmokeFlags([])).toEqual({ smoke: false })
  })
})
