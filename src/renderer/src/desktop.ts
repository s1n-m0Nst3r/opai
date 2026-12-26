import type { CleanupApi } from '../../shared/cleanup'
import type { DependencyCopyApi } from '../../shared/dependencies'
import type { HostsApi } from '../../shared/hosts'
import type { PortsApi } from '../../shared/ports'
import type { StartupApi } from '../../shared/startup'

interface DesktopMessage {
  id?: number
  event?: string
  data: unknown
}

declare global {
  interface Window {
    api: PortsApi & {
      dependencies: DependencyCopyApi
      startup: StartupApi
      hosts: HostsApi
      cleanup: CleanupApi
    }
    ipc?: { postMessage: (payload: string) => void }
    receiveOpaiMessage?: (message: DesktopMessage) => void
  }
}

let nextId = 0
const responses = new Map<number, (result: unknown) => void>()
const listeners = new Map<string, Set<(payload: unknown) => void>>()

function invoke<T>(method: string, ...args: unknown[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = ++nextId
    responses.set(id, (result) => resolve(result as T))
    try {
      if (!window.ipc) throw new Error('桌面进程不可用。')
      window.ipc.postMessage(JSON.stringify({ id, method, args }))
    } catch (error) {
      responses.delete(id)
      reject(error)
    }
  })
}

function subscribe<T>(event: string, listener: (payload: T) => void): () => void {
  const channel = listeners.get(event) ?? new Set()
  const receive = (payload: unknown): void => listener(payload as T)
  channel.add(receive)
  listeners.set(event, channel)
  return () => channel.delete(receive)
}

const dependencies: DependencyCopyApi = {
  load: () => invoke('dependencies:load'),
  save: (configuration) => invoke('dependencies:save', configuration),
  remove: (id) => invoke('dependencies:remove', id),
  browse: (directory, mode) => invoke('dependencies:browse', directory, mode),
  analyze: (configuration) => invoke('dependencies:analyze', configuration),
  start: (id) => invoke('dependencies:start', id),
  cancel: () => invoke('dependencies:cancel'),
  state: () => invoke('dependencies:state'),
  onProgress: (listener) => subscribe('dependencies:progress', listener),
  openDirectory: (directory) => invoke('dependencies:open', directory)
}

const startup: StartupApi = {
  scan: () => invoke('startup:scan'),
  services: () => invoke('startup:services'),
  icon: (id) => invoke('startup:icon', id),
  setEnabled: (id, enabled) => invoke('startup:enabled', id, enabled),
  reveal: (id) => invoke('startup:reveal', id),
  copy: (id, field) => invoke('startup:copy', id, field)
}

const hosts: HostsApi = {
  load: () => invoke('hosts:load'),
  save: (content, digest) => invoke('hosts:save', content, digest),
  reveal: () => invoke('hosts:reveal'),
  elevate: (content, digest) => invoke('hosts:elevate', content, digest),
  clearDraft: () => invoke('hosts:clearDraft'),
  setDirty: (dirty) => void invoke('hosts:dirty', dirty)
}

const cleanup: CleanupApi = {
  preferences: () => invoke('cleanup:preferences'),
  savePreferences: (value) => invoke('cleanup:save-preferences', value),
  listDrives: () => invoke('cleanup:drives'),
  browse: (mode) => invoke('cleanup:browse', mode),
  startScan: (request) => invoke('cleanup:scan', request),
  scanState: (id) => invoke('cleanup:scan-state', id),
  scanSummary: (id) => invoke('cleanup:scan-summary', id),
  cancelScan: (id) => invoke('cleanup:scan-cancel', id),
  scanPage: (id, query) => invoke('cleanup:scan-page', id, query),
  select: (id, action) => invoke('cleanup:select', id, action),
  selection: (id) => invoke('cleanup:selection', id),
  freeze: (id, request) => invoke('cleanup:freeze', id, request),
  startTask: (request) => invoke('cleanup:start', request),
  taskState: (id) => invoke('cleanup:task-state', id),
  cancelTask: (id) => invoke('cleanup:task-cancel', id),
  taskResults: (id, query) => invoke('cleanup:task-results', id, query),
  exportResults: (id) => invoke('cleanup:export', id),
  reveal: (path) => invoke('cleanup:reveal', path),
  elevate: () => invoke('cleanup:elevate'),
  openZip: (path) => invoke('cleanup:zip', path),
  restorePage: (path, query) => invoke('cleanup:restore-page', path, query),
  checkRestore: (request) => invoke('cleanup:check-restore', request),
  listLocks: (id) => invoke('cleanup:locks', id),
  resolveLocks: (id, pids) => invoke('cleanup:resolve-locks', id, pids),
  onProgress: (listener) => subscribe('cleanup:progress', listener),
  onScan: (listener) => subscribe('cleanup:scan', listener)
}

const ports: PortsApi = {
  scan: () => invoke('ports:scan'),
  terminate: (id) => invoke('ports:terminate', id)
}

if (window.ipc) {
  window.receiveOpaiMessage = ({ id, event, data }) => {
    if (event) {
      listeners.get(event)?.forEach((listener) => listener(data))
    } else if (id !== undefined) {
      const resolve = responses.get(id)
      responses.delete(id)
      resolve?.(data)
    }
  }
  window.api = { ...ports, dependencies, startup, hosts, cleanup }
}
