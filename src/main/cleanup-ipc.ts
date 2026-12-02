import { app, BrowserWindow, dialog, ipcMain, shell, utilityProcess } from 'electron'
import type { UtilityProcess } from 'electron'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type {
  CleanupApi,
  CleanupErrorCode,
  CleanupPreferences,
  CleanupResult,
  CleanupTaskResult,
  FilePage,
  FileQuery,
  FreezeRequest,
  FrozenSummary,
  LockingProcess,
  RestoreCheck,
  RestorePage,
  RestoreRequest,
  ScanRequest,
  ScanState,
  ScanSummary,
  SelectionAction,
  SelectionSummary,
  TaskProgress,
  TaskRequest,
  TaskResultsPage,
  TaskState,
  WorkerRequest,
  WorkerResponse,
  ZipListing
} from '../shared/cleanup'
import {
  cleanupLimits,
  defaultFileQuery,
  defaultPreferences,
  normalizeExtension
} from '../shared/cleanup'
import { listLocalDrives } from './services/cleanup/win32'
import { normalizeWindowsPath } from './services/cleanup/paths'
import { relaunchElevated } from './hosts-ipc'

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

let worker: UtilityProcess | null = null
let starting: Promise<void> | null = null
const pending = new Map<string, Pending>()
const taskProgress = new Map<string, TaskProgress>()
const scanStates = new Map<string, ScanState>()
let monitorTimer: NodeJS.Timeout | null = null
let stateDirectory = ''
let workerPid = 0

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send(channel, payload)
}

function handleMessage(message: WorkerResponse): void {
  if (message.type === 'progress') {
    taskProgress.set(message.taskId, message.progress)
    if (taskProgress.size > 50) {
      for (const [taskId, progress] of taskProgress) {
        if (isFinished(progress.phase)) {
          taskProgress.delete(taskId)
          break
        }
      }
    }
    broadcast('cleanup:progress', message.progress)
    return
  }
  if (message.type === 'scan') {
    scanStates.set(message.scanId, message.state)
    if (scanStates.size > 10) {
      const oldest = scanStates.keys().next().value
      if (oldest && oldest !== message.scanId) scanStates.delete(oldest)
    }
    broadcast('cleanup:scan', message.state)
    return
  }
  if (message.type === 'fatal') {
    rejectAll(new Error(message.error))
    return
  }
  const entry = pending.get(message.id)
  if (!entry) return
  clearTimeout(entry.timer)
  pending.delete(message.id)
  if (message.type === 'error')
    entry.reject(Object.assign(new Error(message.error), { code: message.code }))
  else entry.resolve(message.type === 'ready' ? null : message.data)
}

function rejectAll(error: Error): void {
  for (const [id, entry] of pending) {
    clearTimeout(entry.timer)
    entry.reject(error)
    pending.delete(id)
  }
}

async function startWorker(): Promise<void> {
  if (worker) return
  if (starting) return starting
  stateDirectory = join(app.getPath('userData'), 'cleanup')
  await fs.mkdir(join(stateDirectory, 'tasks'), { recursive: true })
  await fs.mkdir(join(stateDirectory, 'scans'), { recursive: true })
  await fs.mkdir(join(stateDirectory, 'zips'), { recursive: true })
  starting = (async () => {
    const child = utilityProcess.fork(join(__dirname, 'cleanup-worker.js'), [], {
      serviceName: 'opai-cleanup',
      stdio: 'pipe',
      execArgv: ['--max-old-space-size=192']
    })
    worker = child
    workerPid = child.pid ?? 0
    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString().trim()
      if (text) console.log(`[cleanup-worker] ${text}`)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString().trim()
      if (text) console.error(`[cleanup-worker] ${text}`)
    })
    child.on('message', (message: WorkerResponse) => handleMessage(message))
    child.on('exit', () => {
      const crashed = worker === child
      if (!crashed) return
      worker = null
      starting = null
      workerPid = 0
      if (monitorTimer) clearInterval(monitorTimer)
      monitorTimer = null
      rejectAll(new Error('文件处理工作进程意外退出，任务已停止。'))
      for (const [taskId, progress] of taskProgress) {
        if (!isFinished(progress.phase)) {
          const failed: TaskProgress = {
            ...progress,
            phase: 'failed',
            message: '工作进程意外退出，任务已停止；未完成的临时文件已清理。'
          }
          taskProgress.set(taskId, failed)
          broadcast('cleanup:progress', failed)
        }
      }
      void cleanupInterruptedTasks()
    })
    await new Promise<void>((resolve, reject) => {
      const id = randomUUID()
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error('文件处理工作进程启动超时。'))
      }, 30_000)
      pending.set(id, {
        resolve: () => {
          clearTimeout(timer)
          resolve()
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
        timer
      })
      child.postMessage({
        type: 'init',
        id,
        options: {
          stateDirectory,
          memoryBudgetMb: cleanupLimits.memoryBudgetMb,
          applicationPath: app.getAppPath(),
          executablePath: process.execPath,
          appVersion: app.getVersion(),
          temporaryDirectory: app.getPath('temp')
        }
      } satisfies WorkerRequest)
    })
    monitorTimer = setInterval(() => {
      if (!worker || !workerPid) return
      const metrics = app.getAppMetrics().find((metric) => metric.pid === workerPid)
      if (!metrics) return
      const privateBytes = (metrics.memory.privateBytes ?? 0) * 1024
      worker.postMessage({ type: 'memory', value: privateBytes } satisfies WorkerRequest)
      const active = [...taskProgress.values()].find((progress) => !isFinished(progress.phase))
      if (active) {
        const memory = active.memory
          ? {
              ...active.memory,
              privateBytes,
              peakPrivateBytes: Math.max(active.memory.peakPrivateBytes, privateBytes)
            }
          : null
        const next = { ...active, memory }
        taskProgress.set(active.taskId, next)
        broadcast('cleanup:progress', next)
      }
    }, 1000)
    monitorTimer.unref()
  })()
  return starting
}

function isFinished(phase: string): boolean {
  return ['completed', 'failed', 'cancelled', 'resource'].includes(phase)
}

async function cleanupInterruptedTasks(): Promise<void> {
  try {
    const entries = await fs.readdir(join(stateDirectory, 'tasks'), { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const directory = join(stateDirectory, 'tasks', entry.name)
      try {
        const info = JSON.parse(await fs.readFile(join(directory, 'pending.json'), 'utf8')) as {
          tempZip?: string
          cdPath?: string
        }
        if (info.tempZip) await fs.unlink(info.tempZip).catch(() => undefined)
        if (info.cdPath) await fs.unlink(info.cdPath).catch(() => undefined)
      } catch {
        /* 没有待清理的临时 ZIP。 */
      }
      try {
        const lines = (await fs.readFile(join(directory, 'pending-restore.jsonl'), 'utf8'))
          .split('\n')
          .filter(Boolean)
        for (const line of lines) {
          const entry = JSON.parse(line) as { temp?: string }
          if (entry.temp) await fs.unlink(entry.temp).catch(() => undefined)
        }
      } catch {
        /* 没有待清理的还原临时文件。 */
      }
    }
  } catch {
    /* 状态目录不可用时忽略。 */
  }
}

function request<T>(message: WorkerRequest, timeoutMs = 180_000): Promise<T> {
  return startWorker().then(
    () =>
      new Promise<T>((resolve, reject) => {
        if (!worker) {
          reject(new Error('文件处理工作进程不可用。'))
          return
        }
        const id = (message as { id: string }).id
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error('文件处理请求超时，请重试。'))
        }, timeoutMs)
        pending.set(id, {
          resolve: (value) => resolve(value as T),
          reject,
          timer
        })
        worker.postMessage(message)
      })
  )
}

function codeOf(error: unknown): CleanupErrorCode {
  const code = (error as { code?: string } | null)?.code
  if (code === 'CANCELLED') return 'cancelled'
  if (code === 'RESOURCE' || code === 'ENOSPC') return 'resource'
  if (code === 'EACCES' || code === 'EPERM') return 'permission'
  if (code === 'ENOENT') return 'not-found'
  if (code === 'EBUSY') return 'busy'
  if (
    code === 'invalid' ||
    code === 'busy' ||
    code === 'not-found' ||
    code === 'permission' ||
    code === 'resource' ||
    code === 'cancelled' ||
    code === 'conflict' ||
    code === 'worker'
  )
    return code
  return 'unknown'
}

async function withCode<T>(operation: () => Promise<T>): Promise<CleanupResult<T>> {
  try {
    return { ok: true, data: await operation() }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : '操作失败，请重试。',
      code: codeOf(error)
    }
  }
}

async function preferencesPath(): Promise<string> {
  return join(app.getPath('userData'), 'cleanup', 'preferences.json')
}

function sanitizePreferences(value: unknown): CleanupPreferences {
  const record = (value ?? {}) as Partial<CleanupPreferences>
  const custom = Array.isArray(record.customExtensions)
    ? [
        ...new Set(
          record.customExtensions
            .map((item) => normalizeExtension(String(item)))
            .filter((item): item is string => Boolean(item))
        )
      ]
    : []
  const excluded = Array.isArray(record.excludedDirectories)
    ? [
        ...new Set(
          record.excludedDirectories.map((item) => String(item)).filter((item) => Boolean(item))
        )
      ]
    : []
  const memory =
    typeof record.memoryBudgetMb === 'number' && Number.isFinite(record.memoryBudgetMb)
      ? Math.min(1024, Math.max(128, Math.round(record.memoryBudgetMb)))
      : defaultPreferences.memoryBudgetMb
  return {
    customExtensions: custom,
    excludedDirectories: excluded,
    lastBackupDirectory:
      typeof record.lastBackupDirectory === 'string' ? record.lastBackupDirectory : null,
    lastRestoreDirectory:
      typeof record.lastRestoreDirectory === 'string' ? record.lastRestoreDirectory : null,
    conflictPolicy:
      record.conflictPolicy === 'overwrite' || record.conflictPolicy === 'rename'
        ? record.conflictPolicy
        : 'skip',
    memoryBudgetMb: memory,
    autoHandleLocks: record.autoHandleLocks === true
  }
}

async function loadPreferences(): Promise<CleanupPreferences> {
  try {
    return sanitizePreferences(JSON.parse(await fs.readFile(await preferencesPath(), 'utf8')))
  } catch {
    return { ...defaultPreferences }
  }
}

async function savePreferences(value: Partial<CleanupPreferences>): Promise<CleanupPreferences> {
  const merged = sanitizePreferences({ ...(await loadPreferences()), ...value })
  await fs.mkdir(join(app.getPath('userData'), 'cleanup'), { recursive: true })
  await fs.writeFile(await preferencesPath(), JSON.stringify(merged), 'utf8')
  return merged
}

async function browse(mode: 'directories' | 'file' | 'save'): Promise<string[] | string | null> {
  if (mode === 'directories') {
    const selected = await dialog.showOpenDialog({
      properties: ['openDirectory', 'multiSelections', 'dontAddToRecent']
    })
    return selected.canceled ? null : selected.filePaths.map((path) => normalizeWindowsPath(path))
  }
  if (mode === 'file') {
    const selected = await dialog.showOpenDialog({
      properties: ['openFile', 'dontAddToRecent'],
      filters: [{ name: 'ZIP 备份', extensions: ['zip'] }]
    })
    return selected.canceled || !selected.filePaths[0]
      ? null
      : normalizeWindowsPath(selected.filePaths[0])
  }
  const selected = await dialog.showSaveDialog({
    filters: [{ name: 'ZIP 备份', extensions: ['zip'] }],
    defaultPath: `opai-backup-${new Date().toISOString().slice(0, 10)}.zip`
  })
  return selected.canceled || !selected.filePath ? null : normalizeWindowsPath(selected.filePath)
}

export function createCleanupApi(): CleanupApi {
  const api: CleanupApi = {
    preferences: () => withCode(loadPreferences),
    savePreferences: (value) => withCode(() => savePreferences(value)),
    listDrives: () => withCode(() => listLocalDrives()),
    browse: (mode) => withCode(() => browse(mode)),
    startScan: (request_: ScanRequest) =>
      withCode(() =>
        request<{ scanId: string }>({ type: 'scan', id: randomUUID(), request: request_ })
      ),
    scanState: (scanId) => withCode(async () => scanStates.get(scanId) ?? null),
    scanSummary: (scanId) =>
      withCode(() =>
        request<ScanSummary | null>({ type: 'scan-summary', id: randomUUID(), scanId })
      ),
    cancelScan: () =>
      withCode(async () => {
        await request({ type: 'scan-cancel', id: randomUUID() })
        return null
      }),
    scanPage: (scanId, query: FileQuery) =>
      withCode(() =>
        request<FilePage>({
          type: 'scan-page',
          id: randomUUID(),
          scanId,
          query: { ...defaultFileQuery, ...query }
        })
      ),
    select: (scanId, action: SelectionAction) =>
      withCode(() =>
        request<SelectionSummary>({ type: 'select', id: randomUUID(), scanId, action })
      ),
    selection: (scanId) =>
      withCode(() => request<SelectionSummary>({ type: 'selection', id: randomUUID(), scanId })),
    freeze: (scanId, request_: FreezeRequest) =>
      withCode(() =>
        request<FrozenSummary>({ type: 'freeze', id: randomUUID(), scanId, request: request_ })
      ),
    startTask: (taskRequest: TaskRequest) =>
      withCode(async () => {
        const taskId = randomUUID()
        await request({ type: 'task', id: randomUUID(), taskId, request: taskRequest }, 1_800_000)
        return { taskId }
      }),
    taskState: (taskId) =>
      withCode(async () => {
        const progress = taskProgress.get(taskId)
        if (!progress) return null as TaskState | null
        const stored = await request<CleanupTaskResult | null>({
          type: 'task-state',
          id: randomUUID(),
          taskId
        }).catch(() => null)
        return { taskId, kind: progress.kind, phase: progress.phase, progress, result: stored }
      }),
    cancelTask: (taskId) =>
      withCode(async () => {
        await request({ type: 'task-cancel', id: randomUUID(), taskId })
        return null
      }),
    taskResults: (taskId, query: FileQuery) =>
      withCode(() =>
        request<TaskResultsPage>({
          type: 'task-results',
          id: randomUUID(),
          taskId,
          query: { ...defaultFileQuery, ...query }
        })
      ),
    exportResults: (taskId) =>
      withCode(() => request<string | null>({ type: 'export-results', id: randomUUID(), taskId })),
    reveal: (target) =>
      withCode(async () => {
        await fs.access(target)
        shell.showItemInFolder(target)
        return null
      }),
    elevate: () =>
      withCode(async () => {
        await relaunchElevated()
        setTimeout(() => {
          app.releaseSingleInstanceLock()
          app.quit()
        }, 250)
        return null
      }),
    openZip: (zipPath) =>
      withCode(() => request<ZipListing>({ type: 'zip-listing', id: randomUUID(), zipPath })),
    restorePage: (zipPath, query: FileQuery) =>
      withCode(() =>
        request<RestorePage>({
          type: 'restore-page',
          id: randomUUID(),
          zipPath,
          query: { ...defaultFileQuery, ...query }
        })
      ),
    checkRestore: (restore: RestoreRequest) =>
      withCode(() =>
        request<RestoreCheck>({ type: 'check-restore', id: randomUUID(), request: restore })
      ),
    listLocks: (taskId) =>
      withCode(() => request<LockingProcess[]>({ type: 'locks', id: randomUUID(), taskId })),
    resolveLocks: (taskId, pids) =>
      withCode(() =>
        request<{ closed: number; killed: number; failed: string[] }>({
          type: 'resolve-locks',
          id: randomUUID(),
          taskId,
          pids
        })
      ),
    onProgress: () => () => undefined,
    onScan: () => () => undefined
  }
  return api
}

export function registerCleanupIpc(): { api: CleanupApi; dispose: () => void } {
  const api = createCleanupApi()

  ipcMain.handle('cleanup:preferences', () => api.preferences())
  ipcMain.handle('cleanup:save-preferences', (_event, value: Partial<CleanupPreferences>) =>
    api.savePreferences(value)
  )
  ipcMain.handle('cleanup:drives', () => api.listDrives())
  ipcMain.handle('cleanup:browse', (_event, mode: 'directories' | 'file' | 'save') =>
    api.browse(mode)
  )
  ipcMain.handle('cleanup:scan', (_event, request_: ScanRequest) => api.startScan(request_))
  ipcMain.handle('cleanup:scan-state', (_event, scanId: string) => api.scanState(scanId))
  ipcMain.handle('cleanup:scan-summary', (_event, scanId: string) => api.scanSummary(scanId))
  ipcMain.handle('cleanup:scan-cancel', (_event, scanId: string) => api.cancelScan(scanId))
  ipcMain.handle('cleanup:scan-page', (_event, scanId: string, query: FileQuery) =>
    api.scanPage(scanId, query)
  )
  ipcMain.handle('cleanup:select', (_event, scanId: string, action: SelectionAction) =>
    api.select(scanId, action)
  )
  ipcMain.handle('cleanup:selection', (_event, scanId: string) => api.selection(scanId))
  ipcMain.handle('cleanup:freeze', (_event, scanId: string, request_: FreezeRequest) =>
    api.freeze(scanId, request_)
  )
  ipcMain.handle('cleanup:start', (_event, request_: TaskRequest) => api.startTask(request_))
  ipcMain.handle('cleanup:task-state', (_event, taskId: string) => api.taskState(taskId))
  ipcMain.handle('cleanup:task-cancel', (_event, taskId: string) => api.cancelTask(taskId))
  ipcMain.handle('cleanup:task-results', (_event, taskId: string, query: FileQuery) =>
    api.taskResults(taskId, query)
  )
  ipcMain.handle('cleanup:export', (_event, taskId: string) => api.exportResults(taskId))
  ipcMain.handle('cleanup:reveal', (_event, target: string) => api.reveal(target))
  ipcMain.handle('cleanup:elevate', () => api.elevate())
  ipcMain.handle('cleanup:zip', (_event, zipPath: string) => api.openZip(zipPath))
  ipcMain.handle('cleanup:restore-page', (_event, zipPath: string, query: FileQuery) =>
    api.restorePage(zipPath, query)
  )
  ipcMain.handle('cleanup:check-restore', (_event, request_: RestoreRequest) =>
    api.checkRestore(request_)
  )
  ipcMain.handle('cleanup:locks', (_event, taskId: string) => api.listLocks(taskId))
  ipcMain.handle('cleanup:resolve-locks', (_event, taskId: string, pids: number[]) =>
    api.resolveLocks(taskId, pids)
  )

  return {
    api,
    dispose: () => {
      if (monitorTimer) clearInterval(monitorTimer)
      monitorTimer = null
      rejectAll(new Error('应用正在退出。'))
      worker?.kill()
      worker = null
    }
  }
}
