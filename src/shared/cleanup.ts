/**
 * 文件归集与清理：主进程、工作进程和界面共用的数据契约。
 * 所有接口只传递分页/汇总数据，文件内容与完整清单不会进入前端内存。
 */

export type CleanupErrorCode =
  | 'invalid'
  | 'busy'
  | 'not-found'
  | 'permission'
  | 'resource'
  | 'cancelled'
  | 'conflict'
  | 'worker'
  | 'unknown'

export type CleanupResult<T> =
  { ok: true; data: T } | { ok: false; error: string; code: CleanupErrorCode }

export type FileTypeGroupId =
  'audio' | 'archive' | 'document' | 'executable' | 'image' | 'video' | 'data'

export interface ExtensionGroup {
  id: FileTypeGroupId
  label: string
  extensions: string[]
}

/** 默认扩展名映射；比较时统一小写，复合扩展名按最长后缀优先。 */
export const extensionGroups: ExtensionGroup[] = [
  {
    id: 'audio',
    label: '音频文件',
    extensions: [
      '.mp3',
      '.wav',
      '.flac',
      '.aac',
      '.m4a',
      '.wma',
      '.ogg',
      '.opus',
      '.ape',
      '.aiff',
      '.aif',
      '.amr',
      '.mid',
      '.midi'
    ]
  },
  {
    id: 'archive',
    label: '压缩文件',
    extensions: [
      '.zip',
      '.rar',
      '.7z',
      '.tar',
      '.gz',
      '.bz2',
      '.xz',
      '.zst',
      '.tgz',
      '.tbz2',
      '.txz',
      '.cab',
      '.tar.gz',
      '.tar.bz2',
      '.tar.xz',
      '.tar.zst'
    ]
  },
  {
    id: 'document',
    label: '文档文件',
    extensions: [
      '.txt',
      '.md',
      '.pdf',
      '.doc',
      '.docx',
      '.xls',
      '.xlsx',
      '.ppt',
      '.pptx',
      '.rtf',
      '.odt',
      '.ods',
      '.odp',
      '.wps',
      '.et',
      '.dps',
      '.epub',
      '.mobi'
    ]
  },
  {
    id: 'executable',
    label: '可执行及安装文件',
    extensions: ['.exe', '.com', '.msi', '.msp', '.msix', '.msixbundle', '.appx', '.appxbundle']
  },
  {
    id: 'image',
    label: '图片文件',
    extensions: [
      '.jpg',
      '.jpeg',
      '.png',
      '.gif',
      '.bmp',
      '.webp',
      '.tif',
      '.tiff',
      '.svg',
      '.ico',
      '.heic',
      '.heif',
      '.avif',
      '.psd'
    ]
  },
  {
    id: 'video',
    label: '视频文件',
    extensions: [
      '.mp4',
      '.mkv',
      '.avi',
      '.mov',
      '.wmv',
      '.flv',
      '.webm',
      '.m4v',
      '.mpeg',
      '.mpg',
      '.ts',
      '.mts',
      '.m2ts',
      '.3gp',
      '.vob',
      '.ogv',
      '.rm',
      '.rmvb'
    ]
  },
  {
    id: 'data',
    label: '数据与配置文件',
    extensions: [
      '.xml',
      '.json',
      '.jsonl',
      '.ndjson',
      '.csv',
      '.tsv',
      '.yaml',
      '.yml',
      '.toml',
      '.ini',
      '.cfg',
      '.conf',
      '.config',
      '.properties',
      '.xsd',
      '.dtd',
      '.xsl',
      '.xslt',
      '.html',
      '.htm',
      '.xhtml'
    ]
  }
]

/** 存在多种用途、需要提示歧义的扩展名。 */
export const ambiguousExtensions: Record<string, string> = {
  '.ts': '“.ts”既可能是视频传输流，也可能是 TypeScript 源码；当前按视频文件统计。',
  '.com': '“.com”既可能是可执行程序，也可能是域名的一部分（仅按文件名判断扩展名）。',
  '.gz': '“.gz”可能属于 .tar.gz 等复合扩展名；已按最长后缀优先匹配。',
  '.config': '“.config”既可能是应用配置，也可能是 .exe.config；按最长后缀优先匹配。'
}

const extensionPattern = /^\.[a-z0-9][a-z0-9.+-]*$/
const displayExtensionPattern = /^\.[\p{L}\p{N}][\p{L}\p{N}.+-]*$/u

/** 规范化为小写、单点前缀的扩展名；无法识别时返回 null。 */
export function normalizeExtension(input: string): string | null {
  const value = input.trim().toLowerCase()
  if (!value) return null
  const prefixed = value.startsWith('.') ? value : `.${value}`
  if (prefixed.includes('..') || !extensionPattern.test(prefixed)) return null
  return prefixed
}

/** 返回文件名中由已知扩展名集合匹配到的最长复合扩展名（小写）。 */
export function matchKnownExtension(name: string, known: ReadonlySet<string>): string | null {
  const lowered = name.toLowerCase()
  if (!lowered.includes('.')) return null
  let index = lowered.indexOf('.', 1)
  let best: string | null = null
  while (index > 0) {
    const candidate = lowered.slice(index)
    if (known.has(candidate) && (!best || candidate.length > best.length)) best = candidate
    index = lowered.indexOf('.', index + 1)
  }
  return best
}

/** 展示用扩展名：优先使用已知集合中的最长复合扩展名，否则取最后一段。 */
export function extensionOf(name: string, known: ReadonlySet<string>): string {
  const matched = matchKnownExtension(name, known)
  if (matched) return matched
  const lowered = name.toLowerCase()
  const index = lowered.lastIndexOf('.')
  if (index <= 0) return ''
  const candidate = lowered.slice(index)
  return displayExtensionPattern.test(candidate) ? candidate : ''
}

export interface TypeSelection {
  /** 全部类型：包含未识别扩展名和无扩展名文件。 */
  allTypes: boolean
  groups: FileTypeGroupId[]
  extensions: string[]
}

export interface CleanupPreferences {
  customExtensions: string[]
  excludedDirectories: string[]
  lastBackupDirectory: string | null
  lastRestoreDirectory: string | null
  conflictPolicy: ConflictPolicy
  memoryBudgetMb: number
  autoHandleLocks: boolean
}

export const defaultPreferences: CleanupPreferences = {
  customExtensions: [],
  excludedDirectories: [],
  lastBackupDirectory: null,
  lastRestoreDirectory: null,
  conflictPolicy: 'skip',
  memoryBudgetMb: 256,
  autoHandleLocks: false
}

export interface DriveInfo {
  root: string
  label: string
  fileSystem: string | null
  totalBytes: number
  freeBytes: number
  volume: string | null
  fixed: boolean
}

export interface ScanRequest {
  /** 文件夹和磁盘根路径；去重与重叠判断在工作进程完成。 */
  roots: string[]
  wholeComputer: boolean
  excludeDirectories: string[]
  selection: TypeSelection
}

export interface CleanupFile {
  id: string
  name: string
  extension: string
  size: number
  path: string
  modifiedAt: string
  volume: string | null
  /** 当前选择状态；由分页接口填充。 */
  selected?: boolean
}

export type FileSort = 'name' | 'size' | 'modified' | 'path'

export interface FileQuery {
  page: number
  pageSize: number
  search: string
  sort: FileSort
  direction: 'asc' | 'desc'
}

export const defaultFileQuery: FileQuery = {
  page: 1,
  pageSize: 100,
  search: '',
  sort: 'name',
  direction: 'asc'
}

export interface FilePage<T extends CleanupFile = CleanupFile> {
  rows: T[]
  page: number
  pageSize: number
  total: number
  totalBytes: number
  matchingBytes: number
  selected: number
  selectedBytes: number
  revision: number
}

export type SelectionAction =
  | { kind: 'page'; query: FileQuery; selected: boolean }
  | { kind: 'ids'; ids: string[]; selected: boolean }
  | { kind: 'all'; query: FileQuery; selected: boolean }
  | { kind: 'invert'; query: FileQuery }
  | { kind: 'clear' }

export interface SelectionSummary {
  files: number
  bytes: number
  totalFiles: number
  totalBytes: number
  revision: number
}

export interface ScanSummary {
  scanId: string
  files: number
  bytes: number
  skippedLinks: number
  skippedOther: number
  errors: number
  durationMs: number
  roots: string[]
  excluded: string[]
  warnings: string[]
}

export interface ScanState {
  scanId: string
  phase: 'scanning' | 'ready' | 'cancelled' | 'failed'
  files: number
  bytes: number
  current: string
  errors: number
  error: string | null
}

export type ConflictPolicy = 'skip' | 'overwrite' | 'rename'

export type CleanupTaskKind = 'backup' | 'delete' | 'backup-delete' | 'restore'

export interface FreezeRequest {
  kind: CleanupTaskKind
  destinationDirectory?: string
  fileName?: string
  append?: boolean
  conflict?: ConflictPolicy
}

export interface FrozenSummary {
  freezeId: string
  kind: CleanupTaskKind
  files: number
  bytes: number
  zipPath: string | null
  destinationDirectory: string | null
  createdAt: string
  scanId: string
  append: boolean
  conflict: ConflictPolicy
}

export interface RestoreRequest {
  zipPath: string
  /** entryId 列表；`all` 表示按查询快照选择全部匹配项。 */
  entries: string[] | { all: true; query: FileQuery }
  mode: 'original' | 'custom'
  targetDirectory?: string
  conflict: ConflictPolicy
}

export interface TaskRequest {
  kind: CleanupTaskKind
  freezeId?: string
  zipPath?: string
  restore?: RestoreRequest
}

export type TaskPhase =
  | 'preparing'
  | 'scanning'
  | 'writing'
  | 'verifying'
  | 'committing'
  | 'deleting'
  | 'extracting'
  | 'completed'
  | 'cancelled'
  | 'failed'
  | 'resource'

export interface MemorySample {
  rss: number
  heapUsed: number
  heapTotal: number
  external: number
  arrayBuffers: number
  privateBytes: number
  peakPrivateBytes: number
  peakRss: number
  budgetBytes: number
}

export interface TaskProgress {
  taskId: string
  kind: CleanupTaskKind
  phase: TaskPhase
  files: number
  bytes: number
  doneFiles: number
  doneBytes: number
  ok: number
  skipped: number
  failed: number
  current: string
  message: string
  memory: MemorySample | null
  startedAt: string
}

export type ResultStatus = 'ok' | 'skipped' | 'failed'

export interface TaskResultRow {
  path: string
  status: ResultStatus
  reason: string | null
  size: number
  zipEntry: string | null
  batchId: string | null
  lockedBy: string[] | null
}

export interface TaskResultsPage {
  rows: TaskResultRow[]
  page: number
  pageSize: number
  total: number
  ok: number
  skipped: number
  failed: number
}

export interface TaskState {
  taskId: string
  kind: CleanupTaskKind
  phase: TaskPhase
  progress: TaskProgress
  result: CleanupTaskResult | null
}

export interface CleanupTaskResult {
  taskId: string
  phase: TaskPhase
  ok: number
  skipped: number
  failed: number
  bytes: number
  durationMs: number
  zipPath: string | null
  outputPath: string | null
  error: string | null
  cancelled: boolean
  resource: boolean
  logPath: string | null
}

export interface LockingProcess {
  pid: number
  name: string
  startedAt: string
  files: string[]
  safe: boolean
  reason: string | null
}

export type BackupVerdict = 'match' | 'mismatch' | 'unconfirmed' | 'invalid'

export interface BatchInfo {
  batchId: string
  createdAt: string
  files: number
  bytes: number
  machineName: string
  toolVersion: string
  verdict: BackupVerdict
  verdictReason: string
  hardwareCrossCheck: 'matched' | 'missing' | 'mismatch'
  credential: 'valid' | 'invalid' | 'missing' | 'unsupported'
}

export interface RestoreEntry extends CleanupFile {
  batchId: string | null
  entryId: string | null
  archivePath: string
  version: number
  versionOf: string | null
}

export interface ZipListing {
  zipPath: string
  format: 'opai' | 'plain'
  totalFiles: number
  totalBytes: number
  batches: BatchInfo[]
  warnings: string[]
}

export interface RestorePage extends FilePage<RestoreEntry> {
  batches: BatchInfo[]
  format: 'opai' | 'plain'
  warnings: string[]
}

export interface RestoreCheckRow {
  entryId: string
  path: string
  targetPath: string | null
  status: 'ok' | 'blocked' | 'conflict'
  reasons: string[]
  conflictWith: string | null
}

export interface RestoreCheck {
  mode: 'original' | 'custom'
  rows: RestoreCheckRow[]
  total: number
  ok: number
  blocked: number
  conflicts: number
  originalAllowed: boolean
  blockedBatches: { batchId: string; verdict: BackupVerdict; reason: string }[]
}

export interface CleanupApi {
  preferences: () => Promise<CleanupResult<CleanupPreferences>>
  savePreferences: (
    value: Partial<CleanupPreferences>
  ) => Promise<CleanupResult<CleanupPreferences>>
  listDrives: () => Promise<CleanupResult<DriveInfo[]>>
  browse: (
    mode: 'directories' | 'file' | 'save'
  ) => Promise<CleanupResult<string[] | string | null>>
  startScan: (request: ScanRequest) => Promise<CleanupResult<{ scanId: string }>>
  scanState: (scanId: string) => Promise<CleanupResult<ScanState | null>>
  scanSummary: (scanId: string) => Promise<CleanupResult<ScanSummary | null>>
  cancelScan: (scanId: string) => Promise<CleanupResult<null>>
  scanPage: (scanId: string, query: FileQuery) => Promise<CleanupResult<FilePage>>
  select: (scanId: string, action: SelectionAction) => Promise<CleanupResult<SelectionSummary>>
  selection: (scanId: string) => Promise<CleanupResult<SelectionSummary>>
  freeze: (scanId: string, request: FreezeRequest) => Promise<CleanupResult<FrozenSummary>>
  startTask: (request: TaskRequest) => Promise<CleanupResult<{ taskId: string }>>
  taskState: (taskId: string) => Promise<CleanupResult<TaskState | null>>
  cancelTask: (taskId: string) => Promise<CleanupResult<null>>
  taskResults: (taskId: string, query: FileQuery) => Promise<CleanupResult<TaskResultsPage>>
  exportResults: (taskId: string) => Promise<CleanupResult<string | null>>
  reveal: (path: string) => Promise<CleanupResult<null>>
  elevate: () => Promise<CleanupResult<null>>
  openZip: (zipPath: string) => Promise<CleanupResult<ZipListing>>
  restorePage: (zipPath: string, query: FileQuery) => Promise<CleanupResult<RestorePage>>
  checkRestore: (request: RestoreRequest) => Promise<CleanupResult<RestoreCheck>>
  listLocks: (taskId: string) => Promise<CleanupResult<LockingProcess[]>>
  resolveLocks: (
    taskId: string,
    pids: number[]
  ) => Promise<CleanupResult<{ closed: number; killed: number; failed: string[] }>>
  onProgress: (listener: (progress: TaskProgress) => void) => () => void
  onScan: (listener: (state: ScanState) => void) => () => void
}

/* ------------------------------------------------------------------ */
/* 工作进程协议（主进程 <-> utilityProcess），消息大小受限。          */
/* ------------------------------------------------------------------ */

export type WorkerRequest =
  | { type: 'init'; id: string; options: WorkerInitOptions }
  | { type: 'shutdown'; id: string }
  | { type: 'memory'; value: number }
  | { type: 'scan'; id: string; request: ScanRequest }
  | { type: 'scan-cancel'; id: string }
  | { type: 'scan-state'; id: string }
  | { type: 'scan-summary'; id: string; scanId: string }
  | { type: 'scan-page'; id: string; scanId: string; query: FileQuery }
  | { type: 'select'; id: string; scanId: string; action: SelectionAction }
  | { type: 'selection'; id: string; scanId: string }
  | { type: 'freeze'; id: string; scanId: string; request: FreezeRequest }
  | { type: 'task'; id: string; taskId: string; request: TaskRequest }
  | { type: 'task-cancel'; id: string; taskId: string }
  | { type: 'task-results'; id: string; taskId: string; query: FileQuery }
  | { type: 'task-state'; id: string; taskId: string }
  | { type: 'export-results'; id: string; taskId: string }
  | { type: 'zip-listing'; id: string; zipPath: string }
  | { type: 'restore-page'; id: string; zipPath: string; query: FileQuery }
  | { type: 'check-restore'; id: string; request: RestoreRequest }
  | { type: 'locks'; id: string; taskId: string }
  | { type: 'resolve-locks'; id: string; taskId: string; pids: number[] }

export interface WorkerInitOptions {
  stateDirectory: string
  memoryBudgetMb: number
  applicationPath: string
  executablePath: string
  appVersion: string
  temporaryDirectory: string
}

export type WorkerResponse =
  | { type: 'ready'; id: string }
  | { type: 'ok'; id: string; data: unknown }
  | { type: 'error'; id: string; error: string; code: CleanupErrorCode }
  | { type: 'progress'; taskId: string; progress: TaskProgress }
  | { type: 'scan'; scanId: string; state: ScanState }
  | { type: 'fatal'; error: string; code: CleanupErrorCode }

/** 资源与内存预算默认值（MiB、字节、条目数）。 */
export const cleanupLimits = {
  chunkBytes: 64 * 1024,
  fileConcurrency: 1,
  memoryBudgetMb: 256,
  memoryPauseRatio: 0.85,
  memoryAbortRatio: 1,
  maxManifestBytes: 256 * 1024 * 1024,
  maxManifestRecordBytes: 32 * 1024,
  maxEntries: 1_000_000,
  maxEntryBytes: 16 * 1024 * 1024 * 1024,
  maxExtractBytes: 64 * 1024 * 1024 * 1024,
  maxOpenFiles: 8,
  maxRuns: 32,
  pageSizeMax: 500,
  progressIntervalMs: 250,
  workerKillTimeoutMs: 15_000,
  diskReserveBytes: 512 * 1024 * 1024
} as const
