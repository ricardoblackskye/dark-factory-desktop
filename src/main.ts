import { existsSync } from 'node:fs'
import path from 'node:path'

import {
  app,
  BrowserWindow,
  Menu,
  nativeImage,
  Tray,
  type MenuItemConstructorOptions,
} from 'electron'

import { loadConfig } from './config.js'
import { createFactoryRunner } from './factory-runner.js'
import { createGitHubSource } from './github-source.js'
import { APP_VERSION, describeApp } from './index.js'
import { createKeyringSecretStore } from './keychain.js'
import { createSafeLogger, redactSecrets, type SafeLogger } from './logger.js'
import {
  buildLoginItemQuery,
  buildLoginItemSettings,
  buildTrayMenuDescriptors,
  formatTrayTooltip,
  isLoginItemSupported,
  parseSmokeFlags,
  renderSettingsHtml,
  type TrayMenuItemDescriptor,
  type WatcherStatusSummary,
} from './shell.js'
import { createStateStore, resolveStatePath } from './state-store.js'
import { createWatcher, DEFAULT_MAX_BACKOFF_MS, type Watcher } from './watcher.js'

const { smoke } = parseSmokeFlags(process.argv)

let tray: Tray | null = null
let settingsWindow: BrowserWindow | null = null
let watcher: Watcher | null = null
let isQuitting = false
let lastRenderedUiKey: string | null = null
let watcherStatus: WatcherStatusSummary = {
  state: 'not-configured',
  lastPollAt: null,
  lastError: null,
  rateLimit: { limited: false, retryAfterMs: null, resetAt: null },
}

function loginItemContext() {
  return {
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    appPath: app.getAppPath(),
  }
}

function getOpenAtLogin(): boolean {
  if (!isLoginItemSupported(process.platform)) {
    return false
  }
  return app.getLoginItemSettings(buildLoginItemQuery(loginItemContext())).openAtLogin
}

function buildSettingsDataUrl(): string {
  const html = renderSettingsHtml({
    appLabel: describeApp(),
    version: APP_VERSION,
    openAtLogin: getOpenAtLogin(),
    loginItemSupported: isLoginItemSupported(process.platform),
    watcherStatus,
  })
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

function buildRenderedUiKey(): string {
  return JSON.stringify({
    state: watcherStatus.state,
    lastPollAt: watcherStatus.lastPollAt,
    lastError: watcherStatus.lastError,
    consecutiveErrors: watcherStatus.consecutiveErrors ?? 0,
    rateLimit: watcherStatus.rateLimit,
    openAtLogin: getOpenAtLogin(),
  })
}

function refreshWatcherUi(): void {
  if (isQuitting) {
    return
  }
  const uiKey = buildRenderedUiKey()
  if (uiKey === lastRenderedUiKey) {
    return
  }
  lastRenderedUiKey = uiKey
  tray?.setToolTip(formatTrayTooltip(describeApp(), watcherStatus))
  refreshTrayMenu()
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    void settingsWindow.loadURL(buildSettingsDataUrl())
  }
}

function setOpenAtLogin(openAtLogin: boolean): void {
  if (!isLoginItemSupported(process.platform)) {
    return
  }
  app.setLoginItemSettings(buildLoginItemSettings({ ...loginItemContext(), openAtLogin }))
  refreshWatcherUi()
}

function toMenuItem(descriptor: TrayMenuItemDescriptor): MenuItemConstructorOptions {
  if (descriptor.type === 'separator') {
    return { type: 'separator' }
  }

  if (descriptor.type === 'checkbox') {
    return {
      type: 'checkbox',
      label: descriptor.label,
      checked: descriptor.checked,
      enabled: descriptor.enabled,
      click: (menuItem) => {
        setOpenAtLogin(menuItem.checked)
      },
    }
  }

  if (!('id' in descriptor)) {
    return {
      type: 'normal',
      label: descriptor.label,
      enabled: false,
    }
  }

  if (descriptor.id === 'toggle-pause') {
    return {
      type: 'normal',
      label: descriptor.label,
      enabled: descriptor.enabled,
      click: () => {
        if (!watcher) {
          return
        }
        if (watcher.getStatus().state === 'paused') {
          watcher.resume()
        } else {
          watcher.pause()
        }
      },
    }
  }

  if (descriptor.id === 'settings') {
    return {
      type: 'normal',
      label: descriptor.label,
      click: () => {
        openSettingsWindow()
      },
    }
  }

  return {
    type: 'normal',
    label: descriptor.label,
    click: () => {
      app.quit()
    },
  }
}

function refreshTrayMenu(): void {
  const descriptors = buildTrayMenuDescriptors({
    appLabel: describeApp(),
    openAtLogin: getOpenAtLogin(),
    loginItemSupported: isLoginItemSupported(process.platform),
    watcherStatus,
  })
  const template = descriptors.map(toMenuItem)
  tray?.setContextMenu(Menu.buildFromTemplate(template))
}

function openSettingsWindow(): void {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    if (settingsWindow.isMinimized()) {
      settingsWindow.restore()
    }
    settingsWindow.show()
    settingsWindow.focus()
    return
  }

  settingsWindow = new BrowserWindow({
    width: 480,
    height: 360,
    resizable: false,
    title: describeApp(),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  void settingsWindow.loadURL(buildSettingsDataUrl())
  settingsWindow.on('closed', () => {
    settingsWindow = null
  })
}

function collectTokenSecrets(token: string | null): string[] | undefined {
  if (!token) {
    return undefined
  }
  const unique = [...new Set([token, token.trim()].filter((value) => value.length > 0))]
  return unique.length > 0 ? unique : undefined
}

async function startWatcher(logger: SafeLogger): Promise<void> {
  let token: string | null = null
  try {
    const config = loadConfig()
    token = await createKeyringSecretStore().getSecret()
    if (isQuitting) {
      return
    }
    if (!token) {
      const missingTokenMessage = 'GitHub token not found in OS keychain. Run "npm run setup".'
      logger.error(missingTokenMessage)
      watcherStatus = {
        state: 'not-configured',
        lastPollAt: null,
        lastError: missingTokenMessage,
        rateLimit: { limited: false, retryAfterMs: null, resetAt: null },
      }
      refreshWatcherUi()
      return
    }

    const tokenSecrets = collectTokenSecrets(token) ?? []
    for (const secret of tokenSecrets) {
      logger.addSecret(secret)
    }
    const store = createStateStore({ statePath: config.statePath, logger })
    const source = createGitHubSource({ token })
    const runner = createFactoryRunner({ config, secrets: tokenSecrets })
    const pollIntervalMs = config.pollIntervalSeconds * 1_000
    watcher = createWatcher({
      source,
      store,
      runner,
      repos: config.watchedRepos,
      pollIntervalMs,
      maxBackoffMs: Math.max(DEFAULT_MAX_BACKOFF_MS, pollIntervalMs),
      logger,
      secrets: tokenSecrets,
    })
    watcher.onStatusChange((nextStatus) => {
      watcherStatus = nextStatus
      refreshWatcherUi()
    })
    watcher.start()
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    const safeMessage = redactSecrets(message, collectTokenSecrets(token))
    logger.error(`Watcher not started: ${safeMessage}`)
    watcherStatus = {
      state: 'not-configured',
      lastPollAt: null,
      lastError: safeMessage,
      rateLimit: { limited: false, retryAfterMs: null, resetAt: null },
    }
    refreshWatcherUi()
  }
}

const SMOKE_SAFETY_TIMEOUT_MS = 30_000
const SMOKE_POLL_INTERVAL_MS = 100

function wireSmokeShutdown(): void {
  const quitSentinelPath = path.join(app.getPath('userData'), '.smoke-quit')
  let quitting = false
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let safetyTimer: ReturnType<typeof setTimeout> | null = null

  const requestSmokeShutdown = (): void => {
    if (quitting) {
      return
    }
    quitting = true
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (safetyTimer) {
      clearTimeout(safetyTimer)
      safetyTimer = null
    }
    app.quit()
  }

  pollTimer = setInterval(() => {
    if (existsSync(quitSentinelPath)) {
      requestSmokeShutdown()
    }
  }, SMOKE_POLL_INTERVAL_MS)
  pollTimer.unref()

  safetyTimer = setTimeout(requestSmokeShutdown, SMOKE_SAFETY_TIMEOUT_MS)
  safetyTimer.unref()

  process.once('SIGINT', requestSmokeShutdown)
  process.once('SIGTERM', requestSmokeShutdown)
}

const gotLock = app.requestSingleInstanceLock()

if (!gotLock) {
  if (smoke) {
    console.log('SMOKE_SECOND_INSTANCE_REFUSED')
  }
  app.quit()
} else {
  app.on('second-instance', () => {
    if (smoke) {
      console.log('SMOKE_SECOND_INSTANCE')
      return
    }
    openSettingsWindow()
  })

  app.on('window-all-closed', () => {
    // Keep running in the system tray when the Settings window is closed.
  })

  app.on('before-quit', () => {
    isQuitting = true
    watcher?.stop()
  })

  app
    .whenReady()
    .then(async () => {
      const iconPath = path.join(app.getAppPath(), 'assets', 'tray-icon.png')
      const icon = nativeImage.createFromPath(iconPath)
      if (icon.isEmpty()) {
        throw new Error(`Tray icon could not be loaded from ${iconPath}`)
      }

      tray = new Tray(icon)
      tray.setToolTip(formatTrayTooltip(describeApp(), watcherStatus))
      refreshTrayMenu()

      const logger = createSafeLogger()

      if (smoke) {
        logger.info(`State store path: ${resolveStatePath()}`)
        console.log(`SMOKE_READY ${describeApp()}`)
        wireSmokeShutdown()
      } else {
        await startWatcher(logger)
      }
    })
    .catch((err: unknown) => {
      console.error(err)
      app.exit(1)
    })
}
