import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  shell,
  Tray,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from 'electron'

import { loadConfig, resolveConfigPath } from './config.js'
import { createFactoryRunner, type FactoryRunner } from './factory-runner.js'
import { createGitHubSource } from './github-source.js'
import { APP_VERSION, describeApp } from './index.js'
import { createKeyringSecretStore } from './keychain.js'
import { createSafeLogger, redactSecrets, type SafeLogger } from './logger.js'
import {
  createNotificationDispatcher,
  formatNotification,
  isSafeExternalIssueUrl,
  resolveLogsDir,
  type FactoryNotification,
  type NotificationDispatcher,
} from './notifications.js'
import {
  buildLoginItemQuery,
  buildLoginItemSettings,
  buildTrayMenuDescriptors,
  formatTrayTooltip,
  isLoginItemSupported,
  parseAppFlags,
  validateRunNowInput,
  type ControlPanelSnapshot,
  type TrayMenuItemDescriptor,
  type WatcherStatusSummary,
} from './shell.js'
import { createStateStore, resolveStatePath } from './state-store.js'
import { createWatcher, DEFAULT_MAX_BACKOFF_MS, type Watcher } from './watcher.js'

const { smoke, uiTest, screenshotPath } = parseAppFlags(process.argv)
const logsDir = resolveLogsDir()
const configPath = resolveConfigPath()

let tray: Tray | null = null
let settingsWindow: BrowserWindow | null = null
let watcher: Watcher | null = null
let activeRunner: FactoryRunner | null = null
let appLogger: SafeLogger | null = null
let watchedRepos: string[] = []
let notificationDispatcher: NotificationDispatcher | null = null
let uiTestPaused = false
let isQuitting = false
let lastRenderedUiKey: string | null = null
let watcherStatus: WatcherStatusSummary = {
  state: 'not-configured',
  lastPollAt: null,
  lastError: null,
  rateLimit: { limited: false, retryAfterMs: null, resetAt: null },
}

const activeNotifications = new Set<Notification>()

function showNativeNotification(notification: FactoryNotification, onClick: () => void): void {
  if (!Notification.isSupported()) {
    return
  }
  const nativeNotification = new Notification({
    title: notification.title,
    body: notification.body,
  })
  activeNotifications.add(nativeNotification)
  const release = (): void => {
    activeNotifications.delete(nativeNotification)
  }
  nativeNotification.once('close', release)
  nativeNotification.once('click', () => {
    release()
    onClick()
  })
  nativeNotification.show()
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

function currentWatcherStatusSummary(): WatcherStatusSummary {
  return {
    ...watcherStatus,
    rateLimit: { ...watcherStatus.rateLimit },
    watchedRepos: [...watchedRepos],
    recentNotifications: notificationDispatcher?.getRecent() ?? [],
  }
}

function buildControlPanelSnapshot(): ControlPanelSnapshot {
  return {
    appLabel: describeApp(),
    version: APP_VERSION,
    openAtLogin: getOpenAtLogin(),
    loginItemSupported: isLoginItemSupported(process.platform),
    watcherStatus: currentWatcherStatusSummary(),
    configPath,
    logsDir,
  }
}

function buildRenderedUiKey(): string {
  const summary = currentWatcherStatusSummary()
  const recent = summary.recentNotifications ?? []
  const latest = recent[0]
  return JSON.stringify({
    state: summary.state,
    lastPollAt: summary.lastPollAt,
    lastError: summary.lastError,
    consecutiveErrors: summary.consecutiveErrors ?? 0,
    rateLimit: summary.rateLimit,
    watchedRepos: summary.watchedRepos ?? [],
    recentNotificationsCount: recent.length,
    latestNotificationTimestamp: latest?.timestamp ?? null,
    latestNotificationTitle: latest?.title ?? null,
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
  const summary = currentWatcherStatusSummary()
  tray?.setToolTip(formatTrayTooltip(describeApp(), summary))
  refreshTrayMenu()
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.send('dfd:state-updated', buildControlPanelSnapshot())
  }
}

function setOpenAtLogin(openAtLogin: boolean): void {
  if (!isLoginItemSupported(process.platform)) {
    return
  }
  app.setLoginItemSettings(buildLoginItemSettings({ ...loginItemContext(), openAtLogin }))
  refreshWatcherUi()
}

function toggleWatcherPause(): void {
  if (uiTest) {
    uiTestPaused = !uiTestPaused
    watcherStatus = {
      ...watcherStatus,
      state: uiTestPaused ? 'paused' : 'running',
    }
    console.log(uiTestPaused ? 'UI_TEST_PAUSED' : 'UI_TEST_RESUMED')
    refreshWatcherUi()
    return
  }

  if (!watcher) {
    return
  }
  if (watcher.getStatus().state === 'paused') {
    watcher.resume()
  } else {
    watcher.pause()
  }
}

async function handleOpenLogs(): Promise<{ ok: boolean; path: string; error?: string }> {
  if (uiTest) {
    console.log('UI_TEST_OPEN_LOGS')
    return { ok: true, path: logsDir }
  }
  try {
    mkdirSync(logsDir, { recursive: true })
    const err = await shell.openPath(logsDir)
    return { ok: err === '', path: logsDir, ...(err ? { error: err } : {}) }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    const safeMessage = redactSecrets(message)
    appLogger?.error(`Failed to open logs directory: ${safeMessage}`)
    return { ok: false, path: logsDir, error: safeMessage }
  }
}

async function handleOpenConfig(): Promise<{ ok: boolean; path: string; error?: string }> {
  if (uiTest) {
    console.log('UI_TEST_OPEN_CONFIG')
    return { ok: true, path: configPath }
  }
  try {
    if (existsSync(configPath)) {
      const err = await shell.openPath(configPath)
      return { ok: err === '', path: configPath, ...(err ? { error: err } : {}) }
    }
    const configDir = path.dirname(configPath)
    mkdirSync(configDir, { recursive: true })
    const err = await shell.openPath(configDir)
    return { ok: err === '', path: configDir, ...(err ? { error: err } : {}) }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    const safeMessage = redactSecrets(message)
    appLogger?.error(`Failed to open config path: ${safeMessage}`)
    return { ok: false, path: configPath, error: safeMessage }
  }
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
        toggleWatcherPause()
      },
    }
  }

  if (descriptor.id === 'run-now') {
    return {
      type: 'normal',
      label: descriptor.label,
      enabled: descriptor.enabled,
      click: () => {
        openSettingsWindow({ focusRunNow: true })
      },
    }
  }

  if (descriptor.id === 'open-logs') {
    return {
      type: 'normal',
      label: descriptor.label,
      enabled: descriptor.enabled,
      click: () => {
        void handleOpenLogs()
      },
    }
  }

  if (descriptor.id === 'open-config') {
    return {
      type: 'normal',
      label: descriptor.label,
      enabled: descriptor.enabled,
      click: () => {
        void handleOpenConfig()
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
    watcherStatus: currentWatcherStatusSummary(),
  })
  const template = descriptors.map(toMenuItem)
  tray?.setContextMenu(Menu.buildFromTemplate(template))
}

function openSettingsWindow(options?: { focusRunNow?: boolean }): BrowserWindow {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    if (settingsWindow.isMinimized()) {
      settingsWindow.restore()
    }
    settingsWindow.show()
    settingsWindow.focus()
    if (options?.focusRunNow) {
      settingsWindow.webContents.send('dfd:focus-run-now')
    }
    return settingsWindow
  }

  const win = new BrowserWindow({
    width: 560,
    height: 760,
    minWidth: 460,
    minHeight: 540,
    resizable: true,
    title: describeApp(),
    webPreferences: {
      preload: path.join(app.getAppPath(), 'dist', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  settingsWindow = win
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => {
    event.preventDefault()
  })

  if (options?.focusRunNow) {
    win.webContents.once('did-finish-load', () => {
      if (!win.isDestroyed()) {
        win.webContents.send('dfd:focus-run-now')
      }
    })
  }

  void win.loadFile(path.join(app.getAppPath(), 'assets', 'panel.html'))
  win.on('closed', () => {
    if (settingsWindow === win) {
      settingsWindow = null
    }
  })

  return win
}

function assertControlPanelSender(event: IpcMainInvokeEvent): void {
  if (
    !settingsWindow ||
    settingsWindow.isDestroyed() ||
    event.sender !== settingsWindow.webContents ||
    event.senderFrame !== settingsWindow.webContents.mainFrame
  ) {
    throw new Error('Unauthorized IPC sender.')
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle('dfd:get-snapshot', (event) => {
    assertControlPanelSender(event)
    return buildControlPanelSnapshot()
  })

  ipcMain.handle('dfd:toggle-pause', (event) => {
    assertControlPanelSender(event)
    toggleWatcherPause()
    return buildControlPanelSnapshot()
  })

  ipcMain.handle('dfd:run-now', (event, rawInput: unknown) => {
    assertControlPanelSender(event)
    const input =
      typeof rawInput === 'object' && rawInput !== null
        ? (rawInput as {
            repo?: unknown
            issue?: unknown
            mode?: unknown
            replyBody?: unknown
          })
        : {}

    const validated = validateRunNowInput({
      repo: input.repo,
      issue: input.issue,
      mode: input.mode,
      replyBody: input.replyBody,
    })

    if (!validated.ok) {
      return { ok: false, message: validated.error }
    }

    const req = validated.request
    if (uiTest) {
      console.log(`UI_TEST_RUN_NOW ${req.repo}#${req.issue} ${req.mode}`)
      return {
        ok: true,
        message: `Started ${req.mode} run for ${req.repo}#${req.issue}.`,
      }
    }

    if (!watcher) {
      return { ok: false, message: 'Watcher is not configured.' }
    }

    if (activeRunner?.isRunning(req.repo, req.issue)) {
      return {
        ok: false,
        status: 'busy',
        message: `A run is already in progress for ${req.repo}#${req.issue}.`,
      }
    }

    void watcher.runNowForIssue(req).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err)
      appLogger?.error(`Manual run failed for ${req.repo}#${req.issue}: ${message}`)
    })

    return {
      ok: true,
      message: `Started ${req.mode} run for ${req.repo}#${req.issue}.`,
    }
  })

  ipcMain.handle('dfd:open-logs', async (event) => {
    assertControlPanelSender(event)
    return handleOpenLogs()
  })

  ipcMain.handle('dfd:open-config', async (event) => {
    assertControlPanelSender(event)
    return handleOpenConfig()
  })

  ipcMain.handle('dfd:open-issue-url', async (event, url: unknown) => {
    assertControlPanelSender(event)
    if (typeof url !== 'string' || !isSafeExternalIssueUrl(url)) {
      return { ok: false, error: 'Refused to open unsafe URL.' }
    }
    if (uiTest) {
      console.log(`UI_TEST_OPEN_ISSUE_URL ${url}`)
      return { ok: true }
    }
    await shell.openExternal(url)
    return { ok: true }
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
    const runner = createFactoryRunner({ config, logsDir, secrets: tokenSecrets })
    watchedRepos = [...config.watchedRepos]
    activeRunner = runner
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
    watcher.onNotification((notification) => {
      notificationDispatcher?.notify(notification)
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

async function runUiTestMode(logger: SafeLogger): Promise<void> {
  try {
    watchedRepos = ['acme/widget', 'acme/api']
    uiTestPaused = false
    watcherStatus = {
      state: 'running',
      lastPollAt: '2026-12-28T18:00:00.000Z',
      lastError: null,
      rateLimit: { limited: false, retryAfterMs: null, resetAt: null },
    }

    notificationDispatcher = createNotificationDispatcher({
      showNotification: () => {},
      openExternal: () => {},
      logger,
    })

    const fixtures = [
      formatNotification({
        kind: 'done',
        repo: 'acme/widget',
        issue: 39,
        detail: 'Factory resume run finished cleanly.',
        dedupeKey: 'ui-test:done:acme/widget#39',
        timestamp: '2026-12-28T17:40:00.000Z',
      }),
      formatNotification({
        kind: 'question',
        repo: 'acme/api',
        issue: 17,
        detail: 'Which OAuth scope should be used for staging?',
        dedupeKey: 'ui-test:question:acme/api#17',
        timestamp: '2026-12-28T17:50:00.000Z',
      }),
      formatNotification({
        kind: 'plan-ready',
        repo: 'acme/widget',
        issue: 42,
        detail: 'Plan posted and awaiting approval.',
        dedupeKey: 'ui-test:plan-ready:acme/widget#42',
        timestamp: '2026-12-28T17:58:00.000Z',
      }),
    ]
    for (const fixture of fixtures) {
      notificationDispatcher.notify(fixture)
    }

    refreshWatcherUi()

    const win = openSettingsWindow()
    await new Promise<void>((resolve) => {
      if (!win.webContents.isLoading()) {
        resolve()
        return
      }
      win.webContents.once('did-finish-load', () => resolve())
    })
    await new Promise((resolve) => setTimeout(resolve, 250))

    console.log('UI_TEST_READY')

    await win.webContents.executeJavaScript(`(async () => {
      const waitFor = async (predicate, label, timeoutMs = 5000) => {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          if (predicate()) return
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        throw new Error('Timed out waiting for: ' + label)
      }

      if (!window.dfdApi) {
        throw new Error('window.dfdApi is missing')
      }

      await waitFor(
        () => document.getElementById('status-badge')?.textContent?.trim() === 'Running',
        'initial Running status badge',
      )

      const watchedText = document.getElementById('watched-repos')?.textContent ?? ''
      if (!watchedText.includes('acme/widget') || !watchedText.includes('acme/api')) {
        throw new Error('Expected watched repos acme/widget and acme/api, got: ' + watchedText)
      }

      const notificationButtons = document.querySelectorAll('#notifications-list .notification-item')
      if (notificationButtons.length !== 3) {
        throw new Error('Expected 3 notification items, got: ' + notificationButtons.length)
      }

      if (!document.getElementById('open-logs-btn') || !document.getElementById('open-config-btn')) {
        throw new Error('Missing open-logs-btn or open-config-btn')
      }
    })()`)
    console.log('UI_TEST_DOM_VERIFIED')

    if (screenshotPath) {
      if (win.isMinimized()) {
        win.restore()
      }
      win.show()
      win.moveTop()
      await win.webContents.executeJavaScript(
        'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
      )
      mkdirSync(path.dirname(screenshotPath), { recursive: true })
      let capturedPng: Buffer | null = null
      let lastCaptureError: unknown
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        try {
          const image = await win.webContents.capturePage()
          if (!image.isEmpty()) {
            capturedPng = image.toPNG()
            break
          }
          lastCaptureError = new Error('Captured screenshot image was empty')
        } catch (captureError) {
          lastCaptureError = captureError
        }
        if (attempt < 5) {
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      }
      if (!capturedPng) {
        throw lastCaptureError instanceof Error
          ? lastCaptureError
          : new Error(String(lastCaptureError ?? 'Failed to capture screenshot'))
      }
      writeFileSync(screenshotPath, capturedPng)
      console.log(`UI_TEST_SCREENSHOT_SAVED ${screenshotPath}`)
    }

    await win.webContents.executeJavaScript(`(async () => {
      const waitFor = async (predicate, label, timeoutMs = 5000) => {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          if (predicate()) return
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        throw new Error('Timed out waiting for: ' + label)
      }

      const toggleBtn = document.getElementById('toggle-pause-btn')
      const badge = document.getElementById('status-badge')
      if (!toggleBtn || !badge) {
        throw new Error('Missing toggle-pause-btn or status-badge')
      }

      toggleBtn.click()
      await waitFor(() => badge.textContent?.trim() === 'Paused', 'Paused status badge')

      toggleBtn.click()
      await waitFor(() => badge.textContent?.trim() === 'Running', 'Running status badge after resume')
    })()`)
    console.log('UI_TEST_TOGGLE_PAUSE_VERIFIED')

    await win.webContents.executeJavaScript(`(async () => {
      const waitFor = async (predicate, label, timeoutMs = 5000) => {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          if (predicate()) return
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        throw new Error('Timed out waiting for: ' + label)
      }

      const repoInput = document.getElementById('run-now-repo')
      const issueInput = document.getElementById('run-now-issue')
      const submitBtn = document.getElementById('run-now-submit')
      const feedback = document.getElementById('run-now-feedback')
      if (!repoInput || !issueInput || !submitBtn || !feedback) {
        throw new Error('Missing run-now form controls')
      }

      repoInput.value = 'acme/widget'
      issueInput.value = '42'
      submitBtn.click()

      await waitFor(
        () => (feedback.textContent ?? '').includes('acme/widget#42'),
        'run-now feedback for acme/widget#42',
      )
    })()`)
    console.log('UI_TEST_RUN_NOW_VERIFIED')

    console.log('UI_TEST_PASSED')
    app.quit()
  } catch (err: unknown) {
    console.error(err)
    app.exit(1)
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
  registerIpcHandlers()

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
      tray.setToolTip(formatTrayTooltip(describeApp(), currentWatcherStatusSummary()))
      refreshTrayMenu()

      const logger = createSafeLogger()
      appLogger = logger
      notificationDispatcher = createNotificationDispatcher({
        showNotification: showNativeNotification,
        openExternal: (url) => shell.openExternal(url),
        logger,
      })

      if (smoke) {
        logger.info(`State store path: ${resolveStatePath()}`)
        console.log(`SMOKE_READY ${describeApp()}`)
        wireSmokeShutdown()
      } else if (uiTest) {
        await runUiTestMode(logger)
      } else {
        await startWatcher(logger)
      }
    })
    .catch((err: unknown) => {
      console.error(err)
      app.exit(1)
    })
}
