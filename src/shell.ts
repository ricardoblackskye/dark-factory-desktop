export interface LoginItemQueryOptions {
  platform: NodeJS.Platform
  isPackaged: boolean
  execPath: string
  appPath: string
}

export type LoginItemSettingsOptions = LoginItemQueryOptions & {
  openAtLogin: boolean
}

export type TrayMenuItemDescriptor =
  | { type: 'normal'; label: string; enabled: false }
  | { type: 'separator' }
  | { type: 'checkbox'; id: 'open-at-login'; label: string; checked: boolean; enabled: boolean }
  | { type: 'normal'; id: 'settings' | 'quit'; label: string }

const HTML_ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
} as const

type HtmlEscapeChar = keyof typeof HTML_ESCAPE_MAP

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPE_MAP[char as HtmlEscapeChar])
}

export function isLoginItemSupported(platform: NodeJS.Platform): boolean {
  return platform === 'win32' || platform === 'darwin'
}

export function buildLoginItemQuery(options: LoginItemQueryOptions): {
  path?: string
  args?: string[]
} {
  if (options.platform === 'win32' && !options.isPackaged) {
    return {
      path: options.execPath,
      args: [options.appPath],
    }
  }

  return {}
}

export function buildLoginItemSettings(options: LoginItemSettingsOptions): {
  openAtLogin: boolean
  path?: string
  args?: string[]
} {
  return {
    openAtLogin: options.openAtLogin,
    ...buildLoginItemQuery(options),
  }
}

export function buildTrayMenuDescriptors(options: {
  appLabel: string
  openAtLogin: boolean
  loginItemSupported: boolean
}): TrayMenuItemDescriptor[] {
  return [
    { type: 'normal', label: options.appLabel, enabled: false },
    { type: 'separator' },
    {
      type: 'checkbox',
      id: 'open-at-login',
      label: 'Start at login',
      checked: options.loginItemSupported && options.openAtLogin,
      enabled: options.loginItemSupported,
    },
    { type: 'normal', id: 'settings', label: 'Settings…' },
    { type: 'separator' },
    { type: 'normal', id: 'quit', label: 'Quit' },
  ]
}

export function renderSettingsHtml(options: {
  appLabel: string
  version: string
  openAtLogin: boolean
  loginItemSupported: boolean
}): string {
  const escapedLabel = escapeHtml(options.appLabel)
  const escapedVersion = escapeHtml(options.version)
  const loginStatus = !options.loginItemSupported
    ? 'Unsupported on Linux'
    : options.openAtLogin
      ? 'Enabled'
      : 'Disabled'

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapedLabel}</title>
    <style>
      :root {
        color-scheme: light dark;
        font-family: system-ui, sans-serif;
      }
      body {
        margin: 0;
        padding: 24px;
        line-height: 1.5;
      }
      h1 {
        margin: 0 0 16px;
        font-size: 1.25rem;
      }
      dl {
        margin: 0;
        display: grid;
        grid-template-columns: auto 1fr;
        gap: 8px 16px;
      }
      dt {
        font-weight: 600;
      }
      dd {
        margin: 0;
      }
    </style>
  </head>
  <body>
    <h1>${escapedLabel}</h1>
    <dl>
      <dt>Version</dt>
      <dd>${escapedVersion}</dd>
      <dt>Start at login</dt>
      <dd>${loginStatus}</dd>
    </dl>
  </body>
</html>`
}

export function parseSmokeFlags(argv: readonly string[]): { smoke: boolean } {
  return { smoke: argv.includes('--smoke') }
}
