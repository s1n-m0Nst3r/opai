import { promises as fs } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import type {
  CleanupErrorCode,
  CleanupTaskKind,
  CleanupTaskResult,
  FilePage,
  FileQuery,
  FreezeRequest,
  FrozenSummary,
  LockingProcess,
  RestoreCheck,
  RestorePage,
  ScanRequest,
  ScanState,
  ScanSummary,
  TaskProgress,
  TaskResultsPage,
  TaskState,
  WorkerInitOptions,
  WorkerRequest,
  WorkerResponse
} from '../shared/cleanup'
import { cleanupLimits } from '../shared/cleanup'
import { runBackup } from './services/cleanup/backup'
import { readLockedFiles, removeFile, runDeleteRows } from './services/cleanup/delete'
import { readJsonl } from './services/cleanup/jsonl'
import { readHardwareUuid } from './services/cleanup/machine'
import { runScan } from './services/cleanup/scan'
import { ScanStore } from './services/cleanup/scan-store'
import {
  checkRestore,
  RestoreStore,
  resolveRestoreSelection,
  runRestore
} from './services/cleanup/restore'
import { TaskContext } from './services/cleanup/task'
import { closeProcess, processesLockingFiles } from './services/cleanup/win32'

interface ParentPort {
  on: (event: 'message', listener: (event: { data: WorkerRequest }) => void) => void
  postMessage: (message: WorkerResponse) => void
}

const port = (process as unknown as { parentPort: ParentPort }).parentPort

let options: WorkerInitOptions | null = null
let scan: {
  id: string
  store: ScanStore
  state: ScanState
  controller: AbortController
  summary: ScanSummary | null
} | null = null
let activeTask: {
  id: string
  kind: CleanupTaskKind
  context: TaskContext
  promise: Promise<CleanupTaskResult>
} | null = null
const taskStates = new Map<string, TaskState>()
const freezes = new Map<string, FrozenSummary>()
const tasks = new Map<string, { directory: string; kind: CleanupTaskKind }>()
let privateBytes = 0
let hardwareUuid: Awaited<ReturnType<typeof readHardwareUuid>> | null = null

function reply(message: WorkerResponse): void {
  port.postMessage(message)
}

function fail(id: string, error: unknown, code: CleanupErrorCode = 'unknown'): void {
  reply({
    type: 'error',
    id,
    error: error instanceof Error ? error.message : String(error),
    code
  })
}

function errorCode(error: unknown): CleanupErrorCode {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'CANCELLED') return 'cancelled'
  if (code === 'RESOURCE') return 'resource'
  if (code === 'ENOSPC') return 'resource'
  if (code === 'EACCES' || code === 'EPERM') return 'permission'
  if (code === 'ENOENT') return 'not-found'
  return 'unknown'
}

async function ensureOptions(): Promise<WorkerInitOptions> {
  if (!options) throw new Error('工作进程尚未初始化。')
  return options
}

function reportTask(progress: TaskProgress): void {
  reply({ type: 'progress', taskId: progress.taskId, progress })
}

function scanState(state: ScanState): void {
  if (scan) scan.state = state
  reply({ type: 'scan', scanId: state.scanId, state })
}

async function handleScan(id: string, request: ScanRequest): Promise<void> {
  if (scan && scan.state.phase === 'scanning') throw new Error('已有扫描正在进行。')
  const init = await ensureOptions()
  const scanId = `scan-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  const store = await ScanStore.create({
    directory: join(init.stateDirectory, 'scans', scanId),
    scanId,
    selection: request.selection,
    roots: request.roots
  })
  const controller = new AbortController()
  scan = {
    id: scanId,
    store,
    controller,
    summary: null,
    state: {
      scanId,
      phase: 'scanning',
      files: 0,
      bytes: 0,
      current: '',
      errors: 0,
      error: null
    }
  }
  scanState(scan.state)
  reply({ type: 'ok', id, data: { scanId } })
  freezes.clear()
  void pruneScans(init.stateDirectory, scanId)
  const storeRef = store
  void (async () => {
    try {
      const summary = await runScan({
        store: storeRef,
        request,
        stateDirectory: init.stateDirectory,
        excludePaths: [init.applicationPath, init.executablePath],
        outputPaths: [],
        report: (state) => scanState(state),
        signal: controller.signal
      })
      if (scan?.id === scanId) scan.summary = summary
      if (scan?.id === scanId)
        scanState({
          scanId,
          phase: 'ready',
          files: summary.files,
          bytes: summary.bytes,
          current: '',
          errors: summary.errors,
          error: null
        })
    } catch (error) {
      const cancelled = errorCode(error) === 'cancelled'
      if (scan?.id === scanId)
        scanState({
          scanId,
          phase: cancelled ? 'cancelled' : 'failed',
          files: storeRef.files,
          bytes: storeRef.bytes,
          current: '',
          errors: 0,
          error: error instanceof Error ? error.message : '扫描失败。'
        })
    }
  })()
}

async function handleTask(
  id: string,
  taskId: string,
  request: {
    kind: CleanupTaskKind
    freezeId?: string
    restore?: import('../shared/cleanup').RestoreRequest
  }
): Promise<void> {
  if (activeTask) throw new Error('已有任务正在执行，请等待完成或取消。')
  const init = await ensureOptions()
  const directory = join(init.stateDirectory, 'tasks', taskId)
  await fs.mkdir(directory, { recursive: true })
  const context = new TaskContext(
    taskId,
    request.kind,
    directory,
    reportTask,
    init.memoryBudgetMb * 1024 * 1024
  )
  tasks.set(taskId, { directory, kind: request.kind })
  const state: TaskState = {
    taskId,
    kind: request.kind,
    phase: 'preparing',
    progress: context.progress(),
    result: null
  }
  taskStates.set(taskId, state)
  if (taskStates.size > 30) {
    const oldest = taskStates.keys().next().value
    if (oldest && oldest !== taskId) taskStates.delete(oldest)
  }
  reply({ type: 'ok', id, data: { taskId } })

  const run = async (): Promise<CleanupTaskResult> => {
    try {
      if (request.kind === 'restore') {
        if (!request.restore) throw new Error('缺少还原参数。')
        const store = await RestoreStore.open(
          request.restore.zipPath,
          join(init.stateDirectory, 'zips')
        )
        const selection = await resolveRestoreSelection(
          store,
          request.restore,
          directory,
          context.signal
        )
        const result = await runRestore({
          context,
          store,
          request: request.restore,
          frozenPath: selection.frozenPath,
          conflict: request.restore.conflict,
          signal: context.signal
        })
        return result
      }
      if (!request.freezeId) throw new Error('缺少冻结清单。')
      const freeze = freezes.get(request.freezeId)
      if (!freeze) throw new Error('冻结清单已失效，请重新扫描并选择。')
      if (!scan || scan.id !== freeze.scanId) throw new Error('扫描索引已失效，请重新扫描。')
      const rows = scan.store.frozenRows(request.freezeId, context.signal)
      if (request.kind === 'delete') {
        const result = await runDeleteTask(context, rows)
        return result
      }
      if (!freeze.zipPath) throw new Error('未指定 ZIP 目标路径。')
      const uuid = hardwareUuid ?? (await readHardwareUuid())
      hardwareUuid = uuid
      const result = await runBackup({
        context,
        freeze,
        rows,
        zipPath: freeze.zipPath,
        append: freeze.append,
        conflict: freeze.conflict,
        deleteAfter: request.kind === 'backup-delete',
        toolVersion: init.appVersion,
        machineName: hostname(),
        hardwareUuid: uuid,
        workDirectory: directory,
        signal: context.signal
      })
      return result
    } catch (error) {
      const code = errorCode(error)
      const phase = code === 'cancelled' ? 'cancelled' : code === 'resource' ? 'resource' : 'failed'
      const result = await context.finish(
        phase,
        error instanceof Error ? error.message : String(error)
      )
      return result
    } finally {
      const current = taskStates.get(taskId)
      if (current) {
        current.phase = context.progress().phase
        current.progress = context.progress()
        current.result = await readTaskResult(directory)
      }
      activeTask = null
    }
  }
  const promise = run()
  activeTask = { id: taskId, kind: request.kind, context, promise }
  void promise
  const interval = setInterval(() => {
    if (!activeTask || activeTask.id !== taskId) {
      clearInterval(interval)
      return
    }
    const usage = process.memoryUsage()
    if (privateBytes > init.memoryBudgetMb * 1024 * 1024) context.updatePrivateBytes(privateBytes)
    else if (usage.rss > init.memoryBudgetMb * 1024 * 1024 * 1.2) context.memoryAborted = true
    else context.publish()
  }, 500)
  interval.unref()
}

async function readTaskResult(directory: string): Promise<CleanupTaskResult | null> {
  try {
    return JSON.parse(
      await fs.readFile(join(directory, 'result.json'), 'utf8')
    ) as CleanupTaskResult
  } catch {
    return null
  }
}

/** 只保留最近 3 次扫描的磁盘索引，避免状态目录无限增长。 */
async function pruneScans(stateDirectory: string, current: string): Promise<void> {
  try {
    const root = join(stateDirectory, 'scans')
    const entries = await fs.readdir(root, { withFileTypes: true })
    const directories = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    if (directories.length <= 3) return
    const stats = await Promise.all(
      directories.map(async (name) => ({
        name,
        mtime: (await fs.stat(join(root, name)).catch(() => ({ mtimeMs: 0 }))).mtimeMs
      }))
    )
    stats.sort((left, right) => right.mtime - left.mtime)
    for (const item of stats.slice(3)) {
      if (item.name === current) continue
      await fs.rm(join(root, item.name), { recursive: true, force: true }).catch(() => undefined)
    }
  } catch {
    /* 清理失败不影响扫描。 */
  }
}

async function runDeleteTask(
  context: TaskContext,
  rows: AsyncIterable<import('./services/cleanup/scan-store').ScanRecord>
): Promise<CleanupTaskResult> {
  await runDeleteRows({ context, rows })
  const result = await context.finish('completed')
  await context.saveResult(result)
  return result
}

async function taskResults(taskId: string, query: FileQuery): Promise<TaskResultsPage> {
  const task = tasks.get(taskId)
  if (!task) throw new Error('任务不存在。')
  const path = join(task.directory, 'results.jsonl')
  const pageSize = Math.min(Math.max(1, query.pageSize), cleanupLimits.pageSizeMax)
  const page = Math.max(1, query.page)
  const rows: TaskResultsPage['rows'] = []
  let total = 0
  let ok = 0
  let skipped = 0
  let failed = 0
  let matched = 0
  const needle = query.search.trim().toLowerCase()
  await readJsonl<{
    p: string
    s: 'ok' | 'skipped' | 'failed'
    r: string | null
    z: string | null
    b: string | null
    l: string[] | null
  }>(
    path,
    (record) => {
      if (record.s === 'ok') ok++
      else if (record.s === 'skipped') skipped++
      else failed++
      total++
      if (needle && !record.p.toLowerCase().includes(needle)) return
      if (matched++ < (page - 1) * pageSize) return
      if (rows.length < pageSize)
        rows.push({
          path: record.p,
          status: record.s,
          reason: record.r,
          size: 0,
          zipEntry: record.z,
          batchId: record.b,
          lockedBy: record.l
        })
    },
    { maxLineBytes: cleanupLimits.maxManifestRecordBytes }
  ).catch(async (error) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  })
  return { rows, page, pageSize, total, ok, skipped, failed }
}

async function exportResults(taskId: string): Promise<string | null> {
  const task = tasks.get(taskId)
  if (!task) throw new Error('任务不存在。')
  const source = join(task.directory, 'results.jsonl')
  const target = join(task.directory, 'failures.csv')
  const writer = await fs.open(target, 'w')
  try {
    await writer.write('"路径","状态","原因","ZIP 条目","批次"\r\n')
    await readJsonl<{ p: string; s: string; r: string | null; z: string | null; b: string | null }>(
      source,
      async (record) => {
        if (record.s === 'ok') return
        const line = [record.p, record.s, record.r ?? '', record.z ?? '', record.b ?? '']
          .map((value) => `"${String(value).replace(/"/g, '""')}"`)
          .join(',')
        await writer.write(`${line}\r\n`)
      },
      { maxLineBytes: cleanupLimits.maxManifestRecordBytes }
    )
  } finally {
    await writer.close()
  }
  return target
}

async function handleLocks(taskId: string): Promise<LockingProcess[]> {
  const task = tasks.get(taskId)
  if (!task) throw new Error('任务不存在。')
  const files = await readLockedFiles(task.directory)
  const result = await processesLockingFiles(files.map((file) => file.p))
  await fs.writeFile(
    join(task.directory, 'locks.json'),
    JSON.stringify({
      processes: result.processes.map((process) => ({
        pid: process.pid,
        startedAt: process.startedAt,
        files: process.files
      })),
      truncated: result.truncated
    }),
    'utf8'
  )
  return result.processes
}

async function resolveLocks(
  taskId: string,
  pids: number[]
): Promise<{ closed: number; killed: number; failed: string[] }> {
  const task = tasks.get(taskId)
  if (!task) throw new Error('任务不存在。')
  let stored: { processes: { pid: number; startedAt: string; files: string[] }[] } = {
    processes: []
  }
  try {
    stored = JSON.parse(
      await fs.readFile(join(task.directory, 'locks.json'), 'utf8')
    ) as typeof stored
  } catch {
    throw new Error('没有可处理的占用记录。')
  }
  let closed = 0
  let killed = 0
  const failed: string[] = []
  const filesToRetry = new Set<string>()
  for (const pid of pids) {
    const record = stored.processes.find((item) => item.pid === pid)
    if (!record) {
      failed.push(`进程 ${pid} 的占用记录已失效。`)
      continue
    }
    const result = await closeProcess(pid, record.startedAt)
    if (result.closed) closed++
    if (result.killed) killed++
    if (result.error) failed.push(`${pid}：${result.error}`)
    if (result.closed || result.killed) record.files.forEach((file) => filesToRetry.add(file))
  }
  if (filesToRetry.size) {
    const locked = await readLockedFiles(task.directory)
    for (const file of filesToRetry) {
      const identity = locked.find((item) => item.p === file)
      if (!identity) continue
      const removal = await removeFile(file, { size: identity.s, mtime: identity.m })
      await fs.appendFile(
        join(task.directory, 'results.jsonl'),
        `${JSON.stringify({ p: file, s: removal.status, r: removal.reason, z: null, b: null, l: null })}\n`,
        'utf8'
      )
    }
    const result = await readTaskResult(task.directory)
    if (result)
      await fs.writeFile(join(task.directory, 'result.json'), JSON.stringify(result), 'utf8')
  }
  return { closed, killed, failed }
}

async function handleZip(zipPath: string): Promise<ReturnType<RestoreStore['listing']>> {
  const init = await ensureOptions()
  const store = await RestoreStore.open(zipPath, join(init.stateDirectory, 'zips'))
  const listing = store.listing()
  return listing
}

async function handleRestorePage(zipPath: string, query: FileQuery): Promise<RestorePage> {
  const init = await ensureOptions()
  const store = await RestoreStore.open(zipPath, join(init.stateDirectory, 'zips'))
  return store.page(query)
}

async function handleCheckRestore(
  request: import('../shared/cleanup').RestoreRequest
): Promise<RestoreCheck> {
  const init = await ensureOptions()
  const store = await RestoreStore.open(request.zipPath, join(init.stateDirectory, 'zips'))
  const directory = join(init.stateDirectory, 'checks', `check-${Date.now()}`)
  await fs.mkdir(directory, { recursive: true })
  return checkRestore({ store, request, workDirectory: directory })
}

async function handleFreeze(scanId: string, request: FreezeRequest): Promise<FrozenSummary> {
  if (!scan || scan.id !== scanId) throw new Error('扫描索引已失效，请重新扫描。')
  const summary = await scan.store.freeze(request)
  freezes.set(summary.freezeId, summary)
  return summary
}

async function handleMessage(message: WorkerRequest): Promise<void> {
  switch (message.type) {
    case 'init':
      options = message.options
      reply({ type: 'ready', id: message.id })
      return
    case 'shutdown':
      reply({ type: 'ok', id: message.id, data: null })
      setTimeout(() => process.exit(0), 50)
      return
    case 'memory':
      privateBytes = message.value
      if (activeTask) activeTask.context.updatePrivateBytes(privateBytes)
      return
    case 'scan':
      await handleScan(message.id, message.request)
      return
    case 'scan-cancel':
      if (scan?.state.phase === 'scanning') {
        scan.controller.abort()
        scan.state.phase = 'cancelled'
        scanState(scan.state)
      }
      reply({ type: 'ok', id: message.id, data: null })
      return
    case 'scan-page': {
      if (!scan || scan.id !== message.scanId) throw new Error('扫描索引已失效。')
      const page: FilePage = await scan.store.query(message.query)
      reply({ type: 'ok', id: message.id, data: page })
      return
    }
    case 'scan-summary': {
      if (!scan || scan.id !== message.scanId) throw new Error('扫描索引已失效。')
      reply({ type: 'ok', id: message.id, data: scan.summary })
      return
    }
    case 'select': {
      if (!scan || scan.id !== message.scanId) throw new Error('扫描索引已失效。')
      const summary = await scan.store.select(message.action)
      reply({ type: 'ok', id: message.id, data: summary })
      return
    }
    case 'selection': {
      if (!scan || scan.id !== message.scanId) throw new Error('扫描索引已失效。')
      reply({ type: 'ok', id: message.id, data: await scan.store.selectionSummary() })
      return
    }
    case 'freeze':
      reply({
        type: 'ok',
        id: message.id,
        data: await handleFreeze(message.scanId, message.request)
      })
      return
    case 'task':
      await handleTask(message.id, message.taskId, message.request)
      return
    case 'task-cancel': {
      if (activeTask?.id === message.taskId) activeTask.context.controller.abort()
      reply({ type: 'ok', id: message.id, data: null })
      return
    }
    case 'task-results':
      reply({ type: 'ok', id: message.id, data: await taskResults(message.taskId, message.query) })
      return
    case 'task-state': {
      const state = taskStates.get(message.taskId)
      reply({ type: 'ok', id: message.id, data: state ?? null })
      return
    }
    case 'export-results':
      reply({ type: 'ok', id: message.id, data: await exportResults(message.taskId) })
      return
    case 'zip-listing':
      reply({ type: 'ok', id: message.id, data: await handleZip(message.zipPath) })
      return
    case 'restore-page':
      reply({
        type: 'ok',
        id: message.id,
        data: await handleRestorePage(message.zipPath, message.query)
      })
      return
    case 'check-restore':
      reply({ type: 'ok', id: message.id, data: await handleCheckRestore(message.request) })
      return
    case 'locks':
      reply({ type: 'ok', id: message.id, data: await handleLocks(message.taskId) })
      return
    case 'resolve-locks':
      reply({
        type: 'ok',
        id: message.id,
        data: await resolveLocks(message.taskId, message.pids)
      })
      return
    default:
      reply({ type: 'error', id: '', error: '未知的工作进程请求。', code: 'invalid' })
  }
}

process.on('uncaughtException', (error) => {
  reply({ type: 'fatal', error: error.message, code: 'worker' })
  setTimeout(() => process.exit(1), 50)
})
process.on('unhandledRejection', (error) => {
  reply({
    type: 'fatal',
    error: error instanceof Error ? error.message : String(error),
    code: 'worker'
  })
  setTimeout(() => process.exit(1), 50)
})

port.on('message', (event) => {
  const message = event.data
  if (message.type === 'init') {
    void handleMessage(message)
    return
  }
  void handleMessage(message).catch((error) => {
    const id = 'id' in message ? message.id : ''
    fail(id, error, errorCode(error))
    if (message.type === 'task') {
      const state = taskStates.get(message.taskId)
      if (state) state.phase = 'failed'
    }
  })
})
