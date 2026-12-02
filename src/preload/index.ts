import { contextBridge, ipcRenderer } from 'electron'
import type { PortsApi } from '../shared/ports'
import type { CopyProgress, DependencyCopyApi } from '../shared/dependencies'
import type { StartupApi } from '../shared/startup'
import type { HostsApi } from '../shared/hosts'
import type { CleanupApi } from '../shared/cleanup'

// Custom APIs for renderer
const dependencies: DependencyCopyApi = {
  load: () => ipcRenderer.invoke('dependencies:load'),
  save: (configuration) => ipcRenderer.invoke('dependencies:save', configuration),
  remove: (id) => ipcRenderer.invoke('dependencies:remove', id),
  browse: (initialDirectory, mode) =>
    ipcRenderer.invoke('dependencies:browse', initialDirectory, mode),
  analyze: (configuration) => ipcRenderer.invoke('dependencies:analyze', configuration),
  start: (previewId) => ipcRenderer.invoke('dependencies:start', previewId),
  cancel: () => ipcRenderer.invoke('dependencies:cancel'),
  state: () => ipcRenderer.invoke('dependencies:state'),
  onProgress: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: CopyProgress): void =>
      listener(progress)
    ipcRenderer.on('dependencies:progress', handler)
    return () => ipcRenderer.removeListener('dependencies:progress', handler)
  },
  openDirectory: (directory) => ipcRenderer.invoke('dependencies:open', directory)
}
const startup: StartupApi = {
  scan: () => ipcRenderer.invoke('startup:scan'),
  setEnabled: (id, enabled) => ipcRenderer.invoke('startup:enabled', id, enabled),
  reveal: (id) => ipcRenderer.invoke('startup:reveal', id)
}
const hosts: HostsApi = {
  load: () => ipcRenderer.invoke('hosts:load'),
  save: (content, digest) => ipcRenderer.invoke('hosts:save', content, digest),
  reveal: () => ipcRenderer.invoke('hosts:reveal'),
  elevate: (content, digest) => ipcRenderer.invoke('hosts:elevate', content, digest),
  clearDraft: () => ipcRenderer.invoke('hosts:clearDraft'),
  setDirty: (dirty) => ipcRenderer.send('hosts:dirty', dirty)
}
const cleanup: CleanupApi = {
  preferences: () => ipcRenderer.invoke('cleanup:preferences'),
  savePreferences: (value) => ipcRenderer.invoke('cleanup:save-preferences', value),
  listDrives: () => ipcRenderer.invoke('cleanup:drives'),
  browse: (mode) => ipcRenderer.invoke('cleanup:browse', mode),
  startScan: (request) => ipcRenderer.invoke('cleanup:scan', request),
  scanState: (scanId) => ipcRenderer.invoke('cleanup:scan-state', scanId),
  scanSummary: (scanId) => ipcRenderer.invoke('cleanup:scan-summary', scanId),
  cancelScan: (scanId) => ipcRenderer.invoke('cleanup:scan-cancel', scanId),
  scanPage: (scanId, query) => ipcRenderer.invoke('cleanup:scan-page', scanId, query),
  select: (scanId, action) => ipcRenderer.invoke('cleanup:select', scanId, action),
  selection: (scanId) => ipcRenderer.invoke('cleanup:selection', scanId),
  freeze: (scanId, request) => ipcRenderer.invoke('cleanup:freeze', scanId, request),
  startTask: (request) => ipcRenderer.invoke('cleanup:start', request),
  taskState: (taskId) => ipcRenderer.invoke('cleanup:task-state', taskId),
  cancelTask: (taskId) => ipcRenderer.invoke('cleanup:task-cancel', taskId),
  taskResults: (taskId, query) => ipcRenderer.invoke('cleanup:task-results', taskId, query),
  exportResults: (taskId) => ipcRenderer.invoke('cleanup:export', taskId),
  reveal: (path) => ipcRenderer.invoke('cleanup:reveal', path),
  elevate: () => ipcRenderer.invoke('cleanup:elevate'),
  openZip: (zipPath) => ipcRenderer.invoke('cleanup:zip', zipPath),
  restorePage: (zipPath, query) => ipcRenderer.invoke('cleanup:restore-page', zipPath, query),
  checkRestore: (request) => ipcRenderer.invoke('cleanup:check-restore', request),
  listLocks: (taskId) => ipcRenderer.invoke('cleanup:locks', taskId),
  resolveLocks: (taskId, pids) => ipcRenderer.invoke('cleanup:resolve-locks', taskId, pids),
  onProgress: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      progress: Parameters<typeof listener>[0]
    ): void => listener(progress)
    ipcRenderer.on('cleanup:progress', handler)
    return () => ipcRenderer.removeListener('cleanup:progress', handler)
  },
  onScan: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      state: Parameters<typeof listener>[0]
    ): void => listener(state)
    ipcRenderer.on('cleanup:scan', handler)
    return () => ipcRenderer.removeListener('cleanup:scan', handler)
  }
}
const api: PortsApi & {
  dependencies: DependencyCopyApi
  startup: StartupApi
  hosts: HostsApi
  cleanup: CleanupApi
} = {
  dependencies,
  startup,
  hosts,
  cleanup,
  scan: () => ipcRenderer.invoke('ports:scan'),
  terminate: (connectionId) => ipcRenderer.invoke('ports:terminate', connectionId)
}

contextBridge.exposeInMainWorld('api', api)
