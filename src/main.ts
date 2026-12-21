import path from 'node:path'

import {
  app,
  BrowserWindow,
  Menu,
  nativeImage,
  Tray,
  type MenuItemConstructorOptions,
} from 'electron'

import { APP_VERSION, describeApp } from './index.js'
import {
  buildLoginItemQuery,
  buildLoginItemSettings,
  buildTrayMenuDescriptors,
  isLoginItemSupported,
  parseSmokeFlags,
  renderSettingsHtml,
  type TrayMenuItemDescriptor,
} from './shell.js'

const { smoke } = parseSmokeFlags(process.argv)

let tray: Tray | null = null
let settingsWindow: BrowserWindow | null = null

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
  })
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

function setOpenAtLogin(openAtLogin: boolean): void {
  if (!isLoginItemSupported(process.platform)) {
    return
  }
  app.setLoginItemSettings(buildLoginItemSettings({ ...loginItemContext(), openAtLogin }))
  refreshTrayMenu()
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    void settingsWindow.loadURL(buildSettingsDataUrl())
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
    width: 420,
    height: 260,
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

function wireSmokeShutdown(): void {
  let quitting = false
  const shutdown = (): void => {
    if (quitting) {
      return
    }
    quitting = true
    app.quit()
  }

  process.stdin.resume()
  process.stdin.on('data', (chunk: Buffer | string) => {
    if (chunk.toString().includes('QUIT')) {
      shutdown()
    }
  })
  process.stdin.once('end', shutdown)
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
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

  app
    .whenReady()
    .then(() => {
      const iconPath = path.join(app.getAppPath(), 'assets', 'tray-icon.png')
      const icon = nativeImage.createFromPath(iconPath)
      if (icon.isEmpty()) {
        throw new Error(`Tray icon could not be loaded from ${iconPath}`)
      }

      tray = new Tray(icon)
      tray.setToolTip(describeApp())
      refreshTrayMenu()

      if (smoke) {
        console.log(`SMOKE_READY ${describeApp()}`)
        wireSmokeShutdown()
      }
    })
    .catch((err: unknown) => {
      console.error(err)
      app.exit(1)
    })
}
