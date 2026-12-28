import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

import type { ControlPanelSnapshot } from './shell.js'

export interface RunNowIpcInput {
  repo: string
  issue: string | number
  mode?: 'start' | 'resume'
  replyBody?: string
}

export interface RunNowIpcResult {
  ok: boolean
  status?: 'busy'
  message?: string
  error?: string
}

export interface OpenPathIpcResult {
  ok: boolean
  path: string
  error?: string
}

export interface OpenIssueUrlIpcResult {
  ok: boolean
  error?: string
}

export interface ControlPanelApi {
  getSnapshot(): Promise<ControlPanelSnapshot>
  togglePause(): Promise<ControlPanelSnapshot>
  runNow(input: RunNowIpcInput): Promise<RunNowIpcResult>
  openLogs(): Promise<OpenPathIpcResult>
  openConfig(): Promise<OpenPathIpcResult>
  openIssueUrl(url: string): Promise<OpenIssueUrlIpcResult>
  onStateUpdated(listener: (snapshot: ControlPanelSnapshot) => void): () => void
  onFocusRunNow(listener: () => void): () => void
}

const dfdApi: ControlPanelApi = {
  getSnapshot: () => ipcRenderer.invoke('dfd:get-snapshot') as Promise<ControlPanelSnapshot>,

  togglePause: () => ipcRenderer.invoke('dfd:toggle-pause') as Promise<ControlPanelSnapshot>,

  runNow: (input: RunNowIpcInput) =>
    ipcRenderer.invoke('dfd:run-now', input) as Promise<RunNowIpcResult>,

  openLogs: () => ipcRenderer.invoke('dfd:open-logs') as Promise<OpenPathIpcResult>,

  openConfig: () => ipcRenderer.invoke('dfd:open-config') as Promise<OpenPathIpcResult>,

  openIssueUrl: (url: string) =>
    ipcRenderer.invoke('dfd:open-issue-url', url) as Promise<OpenIssueUrlIpcResult>,

  onStateUpdated: (listener: (snapshot: ControlPanelSnapshot) => void) => {
    const wrapped = (_event: IpcRendererEvent, snapshot: ControlPanelSnapshot): void => {
      listener(snapshot)
    }
    ipcRenderer.on('dfd:state-updated', wrapped)
    return () => {
      ipcRenderer.removeListener('dfd:state-updated', wrapped)
    }
  },

  onFocusRunNow: (listener: () => void) => {
    const wrapped = (): void => {
      listener()
    }
    ipcRenderer.on('dfd:focus-run-now', wrapped)
    return () => {
      ipcRenderer.removeListener('dfd:focus-run-now', wrapped)
    }
  },
}

contextBridge.exposeInMainWorld('dfdApi', dfdApi)
