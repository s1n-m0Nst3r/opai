<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  ambiguousExtensions,
  defaultFileQuery,
  defaultPreferences,
  extensionGroups,
  normalizeExtension
} from '../../../shared/cleanup'
import type {
  BackupVerdict,
  BatchInfo,
  CleanupApi,
  CleanupFile,
  CleanupPreferences,
  CleanupTaskKind,
  CleanupTaskResult,
  ConflictPolicy,
  DriveInfo,
  FilePage,
  FileQuery,
  FileSort,
  FreezeRequest,
  FrozenSummary,
  LockingProcess,
  ResultStatus,
  RestoreCheck,
  RestoreCheckRow,
  RestoreEntry,
  RestorePage,
  RestoreRequest,
  ScanState,
  SelectionAction,
  TaskPhase,
  TaskProgress,
  TaskRequest,
  TaskResultRow,
  TaskResultsPage,
  TypeSelection,
  ZipListing
} from '../../../shared/cleanup'
import AppIcon from './AppIcon.vue'

type ViewName = 'scan' | 'restore'

const viewOptions: { value: ViewName; label: string }[] = [
  { value: 'scan', label: '扫描与处理' },
  { value: 'restore', label: '备份还原' }
]
const conflictOptions: { value: ConflictPolicy; label: string }[] = [
  { value: 'skip', label: '跳过' },
  { value: 'overwrite', label: '覆盖' },
  { value: 'rename', label: '重命名' }
]
const taskKindLabels: Record<CleanupTaskKind, string> = {
  backup: '仅备份',
  delete: '永久删除',
  'backup-delete': '备份并校验后删除',
  restore: '还原'
}
const phaseLabels: Record<TaskPhase, string> = {
  preparing: '正在准备',
  scanning: '正在扫描',
  writing: '正在写入备份',
  verifying: '正在校验备份',
  committing: '正在提交',
  deleting: '正在删除原文件',
  extracting: '正在解压还原',
  completed: '已完成',
  cancelled: '已取消',
  failed: '失败',
  resource: '内存超出预算，已停止'
}
const verdictLabels: Record<BackupVerdict, string> = {
  match: '本机匹配',
  mismatch: '其他机器',
  unconfirmed: '无法确认',
  invalid: '凭据无效'
}
const crossCheckLabels: Record<BatchInfo['hardwareCrossCheck'], string> = {
  matched: '硬件一致',
  missing: '无硬件信息',
  mismatch: '硬件不一致'
}
const credentialLabels: Record<BatchInfo['credential'], string> = {
  valid: '有效',
  invalid: '无效',
  missing: '缺失',
  unsupported: '不支持'
}
const resultStatusLabels: Record<ResultStatus, string> = {
  ok: '成功',
  skipped: '跳过',
  failed: '失败'
}
const checkStatusLabels: Record<RestoreCheckRow['status'], string> = {
  ok: '可还原',
  blocked: '受阻',
  conflict: '冲突'
}

const view = ref<ViewName>('scan')
const errorBanner = ref('')
const toast = ref('')
let toastTimeout: ReturnType<typeof setTimeout> | undefined
let disposed = false

function cleanupApi(): CleanupApi {
  const cleanup = window.api?.cleanup
  if (!cleanup) throw new Error('请在桌面应用中打开文件归集工具。')
  return cleanup
}

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback
}

function showToast(value: string): void {
  toast.value = value
  clearTimeout(toastTimeout)
  toastTimeout = setTimeout(() => {
    toast.value = ''
  }, 4200)
}

function formatNumber(value: number): string {
  return Number.isFinite(value) ? Math.max(0, value).toLocaleString('zh-CN') : '0'
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let size = bytes / 1024
  let index = 0
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index += 1
  }
  return `${size.toFixed(size >= 10 ? 1 : 2)} ${units[index]}`
}

function formatTime(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
}

function shortId(value: string | null | undefined): string {
  if (!value) return '—'
  return value.length > 14 ? `${value.slice(0, 10)}…` : value
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function copyText(value: string, message: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value)
    showToast(message)
  } catch {
    showToast('无法写入剪贴板，请手动选择文本复制。')
  }
}

/* ------------------------------- 偏好与磁盘 ------------------------------ */

const preferences = ref<CleanupPreferences>({ ...defaultPreferences })
const drives = ref<DriveInfo[]>([])
const loadingDrives = ref(false)
const browsing = ref(false)

async function loadPreferences(): Promise<void> {
  try {
    const result = await cleanupApi().preferences()
    if (!result.ok) throw new Error(result.error)
    preferences.value = result.data
    backupDirectory.value = result.data.lastBackupDirectory ?? ''
    restoreTarget.value = result.data.lastRestoreDirectory ?? ''
    restoreConflict.value = result.data.conflictPolicy
  } catch (reason) {
    errorBanner.value = errorMessage(reason, '无法读取文件归集偏好设置。')
  }
}

async function persistPreferences(
  patch: Partial<CleanupPreferences>,
  failureMessage: string
): Promise<void> {
  try {
    const result = await cleanupApi().savePreferences(patch)
    if (!result.ok) throw new Error(result.error)
    preferences.value = result.data
  } catch (reason) {
    showToast(errorMessage(reason, failureMessage))
  }
}

async function refreshDrives(): Promise<void> {
  if (loadingDrives.value) return
  loadingDrives.value = true
  try {
    const result = await cleanupApi().listDrives()
    if (!result.ok) throw new Error(result.error)
    drives.value = result.data
    driveRoots.value = driveRoots.value.filter((root) =>
      result.data.some((drive) => drive.root === root)
    )
  } catch (reason) {
    showToast(errorMessage(reason, '无法读取磁盘列表。'))
  } finally {
    loadingDrives.value = false
  }
}

async function browsePaths(
  mode: 'directories' | 'file' | 'save'
): Promise<string | string[] | null> {
  const result = await cleanupApi().browse(mode)
  if (!result.ok) throw new Error(result.error)
  return result.data
}

/* -------------------------------- 扫描范围 ------------------------------- */

const folders = ref<string[]>([])
const driveRoots = ref<string[]>([])
const wholeComputer = ref(false)
const scanDirty = ref(false)
const excludedDirectories = computed(() => preferences.value.excludedDirectories)
const scopeRoots = computed(() => [...new Set([...folders.value, ...driveRoots.value])])
const scopeSummary = computed(() => {
  if (wholeComputer.value) {
    return `全机扫描 · ${drives.value.length} 个本地磁盘 · 排除 ${excludedDirectories.value.length} 个目录`
  }
  const roots = scopeRoots.value
  if (!roots.length) return '未选择扫描范围'
  return `${roots.length} 个根路径 · 排除 ${excludedDirectories.value.length} 个目录`
})
const scopeDetail = computed(() => {
  if (wholeComputer.value) {
    return '实际扫描：所有本地固定磁盘（由后端枚举）；系统目录、回收站与卷信息目录默认排除。'
  }
  if (!scopeRoots.value.length) return '请添加文件夹、勾选磁盘，或启用全机扫描。'
  return `实际扫描：${scopeRoots.value.join('；')}`
})

function invalidateScan(message: string): void {
  if (!scanId.value) return
  scanDirty.value = true
  showToast(message)
}

async function addFolders(): Promise<void> {
  if (browsing.value) return
  browsing.value = true
  try {
    const data = await browsePaths('directories')
    const list = Array.isArray(data) ? data : data ? [data] : []
    let added = 0
    for (const item of list) {
      if (!folders.value.includes(item)) {
        folders.value.push(item)
        added += 1
      }
    }
    if (added) invalidateScan(`已添加 ${added} 个文件夹，请重新扫描`)
  } catch (reason) {
    showToast(errorMessage(reason, '无法选择文件夹。'))
  } finally {
    browsing.value = false
  }
}

function removeFolder(path: string): void {
  folders.value = folders.value.filter((item) => item !== path)
  invalidateScan('扫描范围已更改，请重新扫描')
}

function toggleDrive(root: string): void {
  if (driveRoots.value.includes(root))
    driveRoots.value = driveRoots.value.filter((item) => item !== root)
  else driveRoots.value = [...driveRoots.value, root]
  invalidateScan('扫描范围已更改，请重新扫描')
}

function onWholeComputerChange(event: Event): void {
  wholeComputer.value = (event.target as HTMLInputElement).checked
  invalidateScan('扫描范围已更改，请重新扫描')
}

async function addExcludeDirectory(): Promise<void> {
  if (browsing.value) return
  browsing.value = true
  try {
    const data = await browsePaths('directories')
    const list = Array.isArray(data) ? data : data ? [data] : []
    const next = [...excludedDirectories.value]
    let added = 0
    for (const item of list) {
      if (!next.includes(item)) {
        next.push(item)
        added += 1
      }
    }
    if (!added) return
    await persistPreferences({ excludedDirectories: next }, '无法保存排除目录。')
    invalidateScan('排除目录已更新，请重新扫描')
  } catch (reason) {
    showToast(errorMessage(reason, '无法选择排除目录。'))
  } finally {
    browsing.value = false
  }
}

function removeExcludeDirectory(path: string): void {
  const next = excludedDirectories.value.filter((item) => item !== path)
  void persistPreferences({ excludedDirectories: next }, '无法保存排除目录。')
  invalidateScan('排除目录已更新，请重新扫描')
}

/* -------------------------------- 文件类型 ------------------------------- */

const allTypes = ref(false)
const selectedExtensions = ref<string[]>([])
const expandedGroups = ref<string[]>(['document'])
const customInput = ref('')
const customError = ref('')

const typeSummary = computed(() => {
  if (allTypes.value) return '全部类型 · 含未识别扩展名'
  if (!selectedExtensions.value.length) return '未选择类型'
  return `${selectedExtensions.value.length} 个扩展名`
})
const ambiguityHints = computed(() => {
  const keys = allTypes.value
    ? Object.keys(ambiguousExtensions)
    : selectedExtensions.value.filter((extension) => extension in ambiguousExtensions)
  return keys.map((extension) => ({ extension, text: ambiguousExtensions[extension] }))
})

function isExtensionSelected(extension: string): boolean {
  return selectedExtensions.value.includes(extension)
}

function toggleExtension(extension: string): void {
  allTypes.value = false
  if (isExtensionSelected(extension)) {
    selectedExtensions.value = selectedExtensions.value.filter((item) => item !== extension)
  } else {
    selectedExtensions.value = [...selectedExtensions.value, extension]
  }
  invalidateScan('文件类型已更改，请重新扫描')
}

function isGroupExpanded(id: string): boolean {
  return expandedGroups.value.includes(id)
}

function toggleGroupExpanded(id: string): void {
  expandedGroups.value = isGroupExpanded(id)
    ? expandedGroups.value.filter((item) => item !== id)
    : [...expandedGroups.value, id]
}

function groupSelectedCount(group: (typeof extensionGroups)[number]): number {
  return group.extensions.filter((extension) => isExtensionSelected(extension)).length
}

function groupCheckClass(group: (typeof extensionGroups)[number]): 'all' | 'some' | 'none' {
  const selected = groupSelectedCount(group)
  if (!selected) return 'none'
  return selected === group.extensions.length ? 'all' : 'some'
}

function groupAriaChecked(group: (typeof extensionGroups)[number]): 'true' | 'mixed' | 'false' {
  const state = groupCheckClass(group)
  if (state === 'all') return 'true'
  if (state === 'some') return 'mixed'
  return 'false'
}

function toggleGroup(group: (typeof extensionGroups)[number]): void {
  allTypes.value = false
  const selected = groupCheckClass(group) === 'all'
  if (selected) {
    const members = new Set(group.extensions)
    selectedExtensions.value = selectedExtensions.value.filter((item) => !members.has(item))
  } else {
    const merged = new Set([...selectedExtensions.value, ...group.extensions])
    selectedExtensions.value = [...merged]
  }
  invalidateScan('文件类型已更改，请重新扫描')
}

function onAllTypesChange(event: Event): void {
  allTypes.value = (event.target as HTMLInputElement).checked
  invalidateScan('文件类型已更改，请重新扫描')
}

function selectAllExtensions(): void {
  allTypes.value = false
  selectedExtensions.value = extensionGroups.flatMap((group) => group.extensions)
  invalidateScan('文件类型已更改，请重新扫描')
}

function clearExtensions(): void {
  allTypes.value = false
  selectedExtensions.value = []
  invalidateScan('文件类型已更改，请重新扫描')
}

function invertExtensions(): void {
  allTypes.value = false
  const current = new Set(selectedExtensions.value)
  selectedExtensions.value = extensionGroups
    .flatMap((group) => group.extensions)
    .filter((extension) => !current.has(extension))
  invalidateScan('文件类型已更改，请重新扫描')
}

async function addCustomExtensions(): Promise<void> {
  customError.value = ''
  const parts = customInput.value
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean)
  if (!parts.length) {
    customError.value = '请输入扩展名，例如 xml 或 .xml。'
    return
  }
  const invalid: string[] = []
  const known = new Set(extensionGroups.flatMap((group) => group.extensions))
  const next = [...preferences.value.customExtensions]
  const extras: string[] = []
  for (const part of parts) {
    const normalized = normalizeExtension(part)
    if (!normalized) {
      invalid.push(part)
      continue
    }
    if (known.has(normalized)) {
      extras.push(normalized)
      continue
    }
    if (!next.includes(normalized)) next.push(normalized)
    extras.push(normalized)
  }
  if (invalid.length) customError.value = `无法识别：${invalid.join('、')}`
  if (next.length !== preferences.value.customExtensions.length) {
    await persistPreferences({ customExtensions: next }, '无法保存自定义扩展名。')
  }
  if (extras.length) {
    allTypes.value = false
    selectedExtensions.value = [...new Set([...selectedExtensions.value, ...extras])]
    invalidateScan('文件类型已更改，请重新扫描')
    showToast(`已添加扩展名：${extras.join('、')}`)
  } else if (!invalid.length) {
    customError.value = '这些扩展名已存在。'
  }
  if (!invalid.length) customInput.value = ''
}

async function removeCustomExtension(extension: string): Promise<void> {
  const next = preferences.value.customExtensions.filter((item) => item !== extension)
  selectedExtensions.value = selectedExtensions.value.filter((item) => item !== extension)
  await persistPreferences({ customExtensions: next }, '无法保存自定义扩展名。')
  invalidateScan('文件类型已更改，请重新扫描')
}

function buildTypeSelection(): TypeSelection {
  const extensions = [...selectedExtensions.value]
  const groups = extensionGroups
    .filter((group) => group.extensions.every((extension) => extensions.includes(extension)))
    .map((group) => group.id)
  return { allTypes: allTypes.value, groups, extensions }
}

/* -------------------------------- 扫描状态 ------------------------------- */

const scanId = ref<string | null>(null)
const scanState = ref<ScanState | null>(null)
const scanning = ref(false)
const cancellingScan = ref(false)
const scanError = ref('')
const pageData = ref<FilePage | null>(null)
const loadingPage = ref(false)
const pickedRowIds = ref<string[]>([])
const query = ref<FileQuery>({ ...defaultFileQuery, pageSize: 100 })
const searchText = ref('')
let searchTimer: ReturnType<typeof setTimeout> | undefined

const canScan = computed(
  () =>
    !scanning.value &&
    !browsing.value &&
    (wholeComputer.value || scopeRoots.value.length > 0) &&
    (allTypes.value || selectedExtensions.value.length > 0)
)
const scanningText = computed(() => {
  const state = scanState.value
  if (!state) return '正在启动扫描…'
  return `正在扫描：${formatNumber(state.files)} 个文件 · ${formatBytes(state.bytes)} · 错误 ${state.errors}`
})
const scanHint = computed(() => {
  if (scanning.value) return scanningText.value
  if (scanError.value) return scanError.value
  if (scanDirty.value) return '扫描条件已更改，请重新扫描后再处理文件'
  if (pageData.value) {
    return `结果：${formatNumber(pageData.value.total)} 个文件 · ${formatBytes(pageData.value.totalBytes)}`
  }
  return '选择范围与类型后开始扫描；文件清单只保存在工作进程中'
})

const pageRows = computed(() => pageData.value?.rows ?? [])
const selectionFiles = computed(() => pageData.value?.selected ?? 0)
const selectionBytes = computed(() => pageData.value?.selectedBytes ?? 0)
const totalPages = computed(() =>
  Math.max(
    1,
    Math.ceil((pageData.value?.total ?? 0) / (pageData.value?.pageSize ?? query.value.pageSize))
  )
)
const rangeStart = computed(() => {
  const data = pageData.value
  if (!data || !data.total) return 0
  return (data.page - 1) * data.pageSize + 1
})
const rangeEnd = computed(() => {
  const data = pageData.value
  if (!data) return 0
  return Math.min(data.page * data.pageSize, data.total)
})
const pageNumbers = computed(() => {
  const numbers: (number | string)[] = []
  for (let current = 1; current <= totalPages.value; current += 1) {
    if (
      current === 1 ||
      current === totalPages.value ||
      Math.abs(current - (pageData.value?.page ?? 1)) <= 1
    )
      numbers.push(current)
    else if (numbers[numbers.length - 1] !== '…') numbers.push('…')
  }
  return numbers
})

function handleScanState(state: ScanState): void {
  if (!scanId.value || state.scanId !== scanId.value) return
  scanState.value = state
}

async function runScan(): Promise<void> {
  if (scanning.value) return
  if (!wholeComputer.value && !scopeRoots.value.length) {
    showToast('请添加文件夹、勾选磁盘，或启用全机扫描。')
    return
  }
  const selection = buildTypeSelection()
  if (!selection.allTypes && !selection.extensions.length) {
    showToast('请至少选择一个文件类型。')
    return
  }
  scanning.value = true
  scanError.value = ''
  errorBanner.value = ''
  pageData.value = null
  pickedRowIds.value = []
  try {
    const result = await cleanupApi().startScan({
      roots: scopeRoots.value,
      wholeComputer: wholeComputer.value,
      excludeDirectories: [...excludedDirectories.value],
      selection
    })
    if (!result.ok) throw new Error(result.error)
    scanId.value = result.data.scanId
    scanDirty.value = false
    query.value.page = 1
    scanState.value = {
      scanId: result.data.scanId,
      phase: 'scanning',
      files: 0,
      bytes: 0,
      current: '',
      errors: 0,
      error: null
    }
    await waitForScan(result.data.scanId)
  } catch (reason) {
    scanning.value = false
    scanError.value = errorMessage(reason, '扫描失败，请检查范围后重试。')
    showToast(scanError.value)
  }
}

async function waitForScan(id: string): Promise<void> {
  for (let attempt = 0; attempt < 3600; attempt += 1) {
    if (disposed || scanId.value !== id) return
    let state: ScanState | null = null
    try {
      const result = await cleanupApi().scanState(id)
      if (result.ok) state = result.data
    } catch {
      state = null
    }
    if (disposed || scanId.value !== id) return
    if (state) {
      scanState.value = state
      if (state.phase !== 'scanning') {
        scanning.value = false
        if (state.phase === 'ready') await afterScanReady()
        else if (state.phase === 'failed') {
          scanError.value = state.error ?? '扫描失败，请重试。'
          showToast(scanError.value)
        } else {
          showToast('扫描已取消')
        }
        return
      }
    }
    await sleep(600)
  }
  scanning.value = false
  scanError.value = '扫描超时，请缩小范围后重试。'
}

async function afterScanReady(): Promise<void> {
  scanError.value = ''
  query.value.search = ''
  searchText.value = ''
  query.value.page = 1
  await loadPage(1)
  const data = pageData.value
  if (!data || !data.total) showToast('扫描完成，未找到匹配的文件')
  else showToast(`扫描完成：${formatNumber(data.total)} 个文件 · ${formatBytes(data.totalBytes)}`)
}

async function cancelScanAction(): Promise<void> {
  const id = scanId.value
  if (!id || !scanning.value || cancellingScan.value) return
  cancellingScan.value = true
  try {
    const result = await cleanupApi().cancelScan(id)
    if (!result.ok) throw new Error(result.error)
    showToast('已请求取消扫描')
  } catch (reason) {
    showToast(errorMessage(reason, '无法取消扫描。'))
  } finally {
    cancellingScan.value = false
  }
}

function refreshScanPage(): void {
  if (!scanId.value) return
  void loadPage(query.value.page)
}

async function loadPage(target?: number): Promise<void> {
  const id = scanId.value
  if (!id) return
  const nextPage = Math.max(1, target ?? query.value.page)
  loadingPage.value = true
  try {
    const result = await cleanupApi().scanPage(id, { ...query.value, page: nextPage })
    if (!result.ok) throw new Error(result.error)
    pageData.value = result.data
    query.value.page = result.data.page
    syncPickedRows()
  } catch (reason) {
    showToast(errorMessage(reason, '读取扫描结果失败。'))
  } finally {
    loadingPage.value = false
  }
}

function syncPickedRows(): void {
  const data = pageData.value
  if (!data) {
    pickedRowIds.value = []
    return
  }
  const ids = data.rows.map((row) => row.id)
  if (!ids.length || data.selected === 0) {
    pickedRowIds.value = []
    return
  }
  if (data.selected === ids.length) {
    pickedRowIds.value = ids
    return
  }
  pickedRowIds.value = pickedRowIds.value.filter((id) => ids.includes(id))
}

function isRowPicked(row: CleanupFile): boolean {
  return pickedRowIds.value.includes(row.id)
}

function goToPage(target: number): void {
  if (target < 1 || target > totalPages.value) return
  query.value.page = target
  void loadPage(target)
}

function setSort(column: FileSort): void {
  if (query.value.sort === column) {
    query.value.direction = query.value.direction === 'asc' ? 'desc' : 'asc'
  } else {
    query.value.sort = column
    query.value.direction = column === 'size' || column === 'modified' ? 'desc' : 'asc'
  }
  query.value.page = 1
  void loadPage(1)
}

function sortAria(column: FileSort): 'ascending' | 'descending' | 'none' {
  if (query.value.sort !== column) return 'none'
  return query.value.direction === 'asc' ? 'ascending' : 'descending'
}

function sortIcon(column: FileSort): string {
  if (query.value.sort !== column) return 'sort'
  return query.value.direction === 'asc' ? 'up' : 'down'
}

function changePageSize(event: Event): void {
  const size = Number((event.target as HTMLSelectElement).value)
  if (![20, 50, 100].includes(size)) return
  query.value.pageSize = size
  query.value.page = 1
  void loadPage(1)
}

function clearSearch(): void {
  searchText.value = ''
}

async function applySearch(): Promise<void> {
  const id = scanId.value
  if (!id || scanning.value) return
  const next = searchText.value.trim()
  if (next === query.value.search) return
  const hadSelection = selectionFiles.value > 0
  query.value.search = next
  query.value.page = 1
  if (hadSelection) {
    pickedRowIds.value = []
    try {
      const result = await cleanupApi().select(id, { kind: 'clear' })
      if (!result.ok) throw new Error(result.error)
    } catch (reason) {
      showToast(errorMessage(reason, '清空旧选择失败。'))
    }
  }
  await loadPage(1)
  showToast(hadSelection ? '筛选条件已更改，已清空选择' : '筛选条件已更新')
}

watch(searchText, () => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    void applySearch()
  }, 350)
})

/* -------------------------------- 选择操作 ------------------------------- */

const busySelection = ref(false)

async function applySelection(action: SelectionAction, messageText?: string): Promise<void> {
  const id = scanId.value
  if (!id || busySelection.value) return
  busySelection.value = true
  try {
    const result = await cleanupApi().select(id, action)
    if (!result.ok) throw new Error(result.error)
    const currentIds = (pageData.value?.rows ?? []).map((row) => row.id)
    if (action.kind === 'clear') pickedRowIds.value = []
    else if (action.kind === 'invert') pickedRowIds.value = []
    else if (action.kind !== 'ids' && action.selected) pickedRowIds.value = currentIds
    else if (action.kind === 'page') {
      pickedRowIds.value = pickedRowIds.value.filter((id) => !currentIds.includes(id))
    } else pickedRowIds.value = []
    await loadPage(query.value.page)
    if (messageText) showToast(messageText)
  } catch (reason) {
    showToast(errorMessage(reason, '更新选择失败。'))
  } finally {
    busySelection.value = false
  }
}

function selectPageRows(selected: boolean): void {
  if (!scanId.value) return
  void applySelection(
    { kind: 'page', query: { ...query.value }, selected },
    selected ? '已选择本页' : '已取消本页选择'
  )
}

function selectAllRows(selected: boolean): void {
  if (!scanId.value) return
  void applySelection(
    { kind: 'all', query: { ...query.value }, selected },
    selected ? '已选择全部筛选结果' : '已取消全部选择'
  )
}

function invertRows(): void {
  if (!scanId.value) return
  void applySelection({ kind: 'invert', query: { ...query.value } }, '已反选当前筛选结果')
}

function clearRows(): void {
  if (!scanId.value) return
  void applySelection({ kind: 'clear' }, '已清空选择')
}

async function toggleRow(row: CleanupFile): Promise<void> {
  const id = scanId.value
  if (!id || busySelection.value) return
  const target = !isRowPicked(row)
  const before = selectionFiles.value
  if (!target && before <= 0) return
  const expected = before + (target ? 1 : -1)
  busySelection.value = true
  try {
    const result = await cleanupApi().select(id, {
      kind: 'ids',
      ids: [row.id],
      selected: target
    })
    if (!result.ok) throw new Error(result.error)
    if (result.data.files !== expected) {
      await loadPage(query.value.page)
      showToast('选择状态已变化，请刷新后重试。')
      return
    }
    pickedRowIds.value = target
      ? [...pickedRowIds.value, row.id]
      : pickedRowIds.value.filter((value) => value !== row.id)
    await loadPage(query.value.page)
  } catch (reason) {
    showToast(errorMessage(reason, '无法勾选该文件。'))
  } finally {
    busySelection.value = false
  }
}

/* -------------------------------- 处理任务 ------------------------------- */

const backupDirectory = ref('')
const backupFileName = ref(defaultBackupName())
const backupAppend = ref(false)
const freezing = ref(false)
const starting = ref(false)
const frozen = ref<FrozenSummary | null>(null)
const confirmError = ref('')
const confirmDialog = ref<HTMLDialogElement>()
const confirmCancelButton = ref<HTMLButtonElement>()
let actionTrigger: HTMLElement | null = null

const taskId = ref<string | null>(null)
const taskKind = ref<CleanupTaskKind>('backup')
const progress = ref<TaskProgress | null>(null)
const taskResult = ref<CleanupTaskResult | null>(null)
const results = ref<TaskResultsPage | null>(null)
const resultQuery = ref<FileQuery>({ ...defaultFileQuery, pageSize: 50 })
const exporting = ref(false)
const loadingResults = ref(false)
const cancellingTask = ref(false)
const restoring = ref(false)
let finishing = false
let taskSettled = false

function defaultBackupName(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `opai-backup-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours()
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}.zip`
}

function resetBackupName(): void {
  backupFileName.value = defaultBackupName()
}

const taskRunning = computed(() => {
  const phase = progress.value?.phase
  if (!phase) return false
  return !['completed', 'cancelled', 'failed', 'resource'].includes(phase)
})
const processing = computed(
  () => freezing.value || starting.value || taskRunning.value || restoring.value
)
const canProcess = computed(
  () =>
    Boolean(scanId.value) &&
    !scanDirty.value &&
    !scanning.value &&
    selectionFiles.value > 0 &&
    !processing.value
)
const progressPercent = computed(() => {
  const value = progress.value
  if (!value) return 0
  if (value.phase === 'completed') return 100
  const total = value.bytes > 0 ? value.bytes : value.files
  const done = value.bytes > 0 ? value.doneBytes : value.doneFiles
  if (!total) return 0
  return Math.min(99, Math.max(0, Math.round((done / total) * 100)))
})
const memoryRatio = computed(() => {
  const memory = progress.value?.memory
  if (!memory || !memory.budgetBytes) return 0
  return memory.privateBytes / memory.budgetBytes
})
const isFinished = computed(() => progress.value?.phase === 'completed')
const confirmDescription = computed(() => {
  const value = frozen.value
  if (!value) return ''
  if (value.kind === 'delete')
    return `将永久删除 ${formatNumber(value.files)} 个文件，共 ${formatBytes(value.bytes)}；删除后无法恢复。`
  if (value.kind === 'backup-delete')
    return `将把 ${formatNumber(value.files)} 个文件（${formatBytes(
      value.bytes
    )}）写入 ZIP，逐条校验通过后删除原文件；校验失败的文件会保留。`
  return `将把 ${formatNumber(value.files)} 个文件（${formatBytes(
    value.bytes
  )}）写入 ZIP 备份，原文件保持不变。`
})
const confirmActionLabel = computed(() => {
  const value = frozen.value
  if (!value) return '开始'
  if (value.kind === 'delete') return '永久删除'
  if (value.kind === 'backup-delete') return '备份并删除'
  return '开始备份'
})
const resultRows = computed(() => results.value?.rows ?? [])
const resultTotalPages = computed(() =>
  Math.max(
    1,
    Math.ceil((results.value?.total ?? 0) / (results.value?.pageSize ?? resultQuery.value.pageSize))
  )
)
const resultRangeStart = computed(() => {
  const value = results.value
  if (!value || !value.total) return 0
  return (value.page - 1) * value.pageSize + 1
})
const resultRangeEnd = computed(() => {
  const value = results.value
  if (!value) return 0
  return Math.min(value.page * value.pageSize, value.total)
})
const resultPageNumbers = computed(() => {
  const numbers: (number | string)[] = []
  for (let current = 1; current <= resultTotalPages.value; current += 1) {
    if (
      current === 1 ||
      current === resultTotalPages.value ||
      Math.abs(current - (results.value?.page ?? 1)) <= 1
    )
      numbers.push(current)
    else if (numbers[numbers.length - 1] !== '…') numbers.push('…')
  }
  return numbers
})

async function chooseBackupDirectory(): Promise<void> {
  if (browsing.value) return
  browsing.value = true
  try {
    const data = await browsePaths('directories')
    const path = Array.isArray(data) ? data[0] : data
    if (!path) return
    backupDirectory.value = path
    await persistPreferences({ lastBackupDirectory: path }, '无法保存备份目录。')
  } catch (reason) {
    showToast(errorMessage(reason, '无法选择保存目录。'))
  } finally {
    browsing.value = false
  }
}

async function requestTask(kind: CleanupTaskKind, event: MouseEvent): Promise<void> {
  const id = scanId.value
  if (!id || processing.value) return
  if (scanDirty.value) {
    showToast('扫描条件已更改，请重新扫描后再处理。')
    return
  }
  if (selectionFiles.value <= 0) {
    showToast('请先勾选要处理的文件。')
    return
  }
  const request: FreezeRequest = { kind }
  if (kind !== 'delete') {
    const directory = backupDirectory.value.trim()
    const fileName = backupFileName.value.trim()
    if (!directory) {
      showToast('请选择备份 ZIP 的保存目录。')
      return
    }
    if (!fileName) {
      showToast('请填写备份文件名。')
      return
    }
    if (!/\.zip$/i.test(fileName)) {
      showToast('备份文件名需要以 .zip 结尾。')
      return
    }
    request.destinationDirectory = directory
    request.fileName = fileName
    request.append = backupAppend.value
  }
  actionTrigger = event.currentTarget as HTMLElement
  freezing.value = true
  errorBanner.value = ''
  try {
    const result = await cleanupApi().freeze(id, request)
    if (!result.ok) throw new Error(result.error)
    frozen.value = result.data
    confirmError.value = ''
    await nextTick()
    confirmDialog.value?.showModal()
    confirmCancelButton.value?.focus()
  } catch (reason) {
    showToast(errorMessage(reason, '无法准备处理任务。'))
  } finally {
    freezing.value = false
  }
}

function closeConfirm(): void {
  if (starting.value) return
  confirmDialog.value?.close()
  frozen.value = null
  confirmError.value = ''
  if (actionTrigger?.isConnected && !actionTrigger.matches(':disabled')) actionTrigger.focus()
  actionTrigger = null
}

function handleDialogClick(event: MouseEvent): void {
  const dialog = confirmDialog.value
  if (!dialog || event.target !== dialog) return
  const bounds = dialog.getBoundingClientRect()
  if (
    event.clientX < bounds.left ||
    event.clientX > bounds.right ||
    event.clientY < bounds.top ||
    event.clientY > bounds.bottom
  )
    closeConfirm()
}

function beginTask(id: string, kind: CleanupTaskKind): void {
  taskId.value = id
  taskKind.value = kind
  finishing = false
  taskSettled = false
  progress.value = null
  taskResult.value = null
  results.value = null
  cancellingTask.value = false
  resultQuery.value = { ...defaultFileQuery, pageSize: resultQuery.value.pageSize }
  showToast(`${taskKindLabels[kind]}已开始`)
  // Small tasks can finish before the start reply reaches this window.
  void cleanupApi().taskState(id).then((state) => {
    if (state.ok && state.data && !progress.value) handleProgress(state.data.progress)
  })
}

async function startFrozenTask(): Promise<void> {
  const value = frozen.value
  if (!value || starting.value) return
  starting.value = true
  confirmError.value = ''
  try {
    const request: TaskRequest = { kind: value.kind, freezeId: value.freezeId }
    const result = await cleanupApi().startTask(request)
    if (!result.ok) throw new Error(result.error)
    beginTask(result.data.taskId, value.kind)
    confirmDialog.value?.close()
    frozen.value = null
    actionTrigger?.focus()
    actionTrigger = null
  } catch (reason) {
    confirmError.value = errorMessage(reason, '无法启动任务。')
  } finally {
    starting.value = false
  }
}

function handleProgress(value: TaskProgress): void {
  if (!taskId.value || value.taskId !== taskId.value) return
  progress.value = value
  if (!taskSettled && ['completed', 'cancelled', 'failed', 'resource'].includes(value.phase))
    void finishTask()
}

function setAutoHandleLocks(event: Event): void {
  const checked = (event.target as HTMLInputElement).checked
  void persistPreferences({ autoHandleLocks: checked }, '无法保存占用处理设置。')
}

async function finishTask(): Promise<void> {
  const id = taskId.value
  if (!id || finishing || taskSettled) return
  finishing = true
  taskSettled = true
  try {
    const state = await cleanupApi().taskState(id)
    if (state.ok && state.data) {
      taskResult.value = state.data.result
      if (state.data.progress) progress.value = state.data.progress
    }
    await loadResults(1)
    if (taskKind.value === 'restore') await loadRestorePage()
    else await loadPage(query.value.page)
    if (preferences.value.autoHandleLocks && (results.value?.failed ?? 0) > 0) {
      const failedRow = results.value?.rows.find((row) => row.status === 'failed')
      if (failedRow) void openLocks(failedRow)
    }
    const result = taskResult.value
    if (result) {
      if (result.phase === 'completed')
        showToast(
          `已完成：成功 ${formatNumber(result.ok)} 个、跳过 ${formatNumber(
            result.skipped
          )} 个、失败 ${formatNumber(result.failed)} 个`
        )
      else showToast(`${phaseLabels[result.phase]}：成功 ${result.ok} 个、失败 ${result.failed} 个`)
    }
  } catch (reason) {
    showToast(errorMessage(reason, '无法读取任务结果。'))
  } finally {
    finishing = false
  }
}

async function cancelTask(): Promise<void> {
  const id = taskId.value
  if (!id || !taskRunning.value || cancellingTask.value) return
  cancellingTask.value = true
  try {
    const result = await cleanupApi().cancelTask(id)
    if (!result.ok) throw new Error(result.error)
    showToast('已请求取消任务')
  } catch (reason) {
    showToast(errorMessage(reason, '无法取消任务。'))
  } finally {
    cancellingTask.value = false
  }
}

async function loadResults(target?: number): Promise<void> {
  const id = taskId.value
  if (!id) return
  loadingResults.value = true
  try {
    const result = await cleanupApi().taskResults(id, {
      ...resultQuery.value,
      page: Math.max(1, target ?? resultQuery.value.page)
    })
    if (!result.ok) throw new Error(result.error)
    results.value = result.data
    resultQuery.value.page = result.data.page
  } catch (reason) {
    showToast(errorMessage(reason, '读取任务结果失败。'))
  } finally {
    loadingResults.value = false
  }
}

function goToResultPage(target: number): void {
  if (target < 1 || target > resultTotalPages.value) return
  resultQuery.value.page = target
  void loadResults(target)
}

const needsElevation = computed(() => {
  const result = taskResult.value
  if (!result) return false
  const reasons = (results.value?.rows ?? []).map((row) => row.reason ?? '').join(' ')
  return /管理员|拒绝访问|权限/.test(`${result.error ?? ''} ${reasons}`)
})

async function restartElevated(): Promise<void> {
  try {
    const result = await cleanupApi().elevate()
    if (!result.ok) throw new Error(result.error)
    showToast('正在以管理员身份重启…')
  } catch (reason) {
    showToast(errorMessage(reason, '无法以管理员身份重启。'))
  }
}

async function exportFailures(): Promise<void> {
  const id = taskId.value
  if (!id || exporting.value) return
  exporting.value = true
  try {
    const result = await cleanupApi().exportResults(id)
    if (!result.ok) throw new Error(result.error)
    showToast(result.data ? `已导出失败明细：${result.data}` : '没有可导出的失败明细')
  } catch (reason) {
    showToast(errorMessage(reason, '导出失败明细失败。'))
  } finally {
    exporting.value = false
  }
}

async function revealZipLocation(): Promise<void> {
  const path = taskResult.value?.zipPath
  if (!path) return
  const reveal = window.api?.cleanup?.reveal
  if (typeof reveal !== 'function') {
    await copyText(path, '已复制 ZIP 路径，可在资源管理器中打开')
    return
  }
  try {
    const result = await reveal(path)
    if (!result.ok) throw new Error(result.error)
  } catch (reason) {
    showToast(errorMessage(reason, '无法打开 ZIP 所在位置，已复制路径。'))
    try {
      await navigator.clipboard.writeText(path)
    } catch {
      /* 复制失败时保留提示即可。 */
    }
  }
}

/* -------------------------------- 占用进程 ------------------------------- */

const locksDialog = ref<HTMLDialogElement>()
const locks = ref<LockingProcess[]>([])
const lockTarget = ref<TaskResultRow | null>(null)
const selectedPids = ref<number[]>([])
const loadingLocks = ref(false)
const resolvingLocks = ref(false)
const lockError = ref('')

async function openLocks(row: TaskResultRow): Promise<void> {
  lockTarget.value = row
  lockError.value = ''
  locks.value = []
  selectedPids.value = []
  await nextTick()
  locksDialog.value?.showModal()
  await refreshLocks()
}

async function refreshLocks(): Promise<void> {
  const id = taskId.value
  if (!id) return
  loadingLocks.value = true
  lockError.value = ''
  try {
    const result = await cleanupApi().listLocks(id)
    if (!result.ok) throw new Error(result.error)
    locks.value = result.data
    selectedPids.value = result.data.filter((item) => item.safe).map((item) => item.pid)
  } catch (reason) {
    lockError.value = errorMessage(reason, '无法读取占用进程。')
  } finally {
    loadingLocks.value = false
  }
}

function isPidSelected(pid: number): boolean {
  return selectedPids.value.includes(pid)
}

function togglePid(pid: number): void {
  selectedPids.value = isPidSelected(pid)
    ? selectedPids.value.filter((value) => value !== pid)
    : [...selectedPids.value, pid]
}

function closeLocks(): void {
  if (resolvingLocks.value) return
  locksDialog.value?.close()
  lockTarget.value = null
  locks.value = []
}

async function resolveLocksAction(): Promise<void> {
  const id = taskId.value
  if (!id || !selectedPids.value.length || resolvingLocks.value) return
  resolvingLocks.value = true
  lockError.value = ''
  try {
    const result = await cleanupApi().resolveLocks(id, selectedPids.value)
    if (!result.ok) throw new Error(result.error)
    const failed = result.data.failed.length
    showToast(
      `已结束 ${result.data.closed} 个进程，强制结束 ${result.data.killed} 个${
        failed ? `，${failed} 个失败` : ''
      }`
    )
    await refreshLocks()
  } catch (reason) {
    lockError.value = errorMessage(reason, '无法结束占用进程。')
  } finally {
    resolvingLocks.value = false
  }
}

/* -------------------------------- 备份还原 ------------------------------- */

const restoreZipInput = ref('')
const zipListing = ref<ZipListing | null>(null)
const readingZip = ref(false)
const zipError = ref('')
const restoreQuery = ref<FileQuery>({ ...defaultFileQuery, pageSize: 100 })
const restorePage = ref<RestorePage | null>(null)
const restoreSearch = ref('')
const selectedEntryIds = ref<string[]>([])
const restoreAllMatching = ref(false)
const restoreMode = ref<'original' | 'custom'>('original')
const restoreTarget = ref('')
const restoreConflict = ref<ConflictPolicy>('skip')
const restoreCheck = ref<RestoreCheck | null>(null)
const checking = ref(false)
const loadingRestore = ref(false)
let restoreSearchTimer: ReturnType<typeof setTimeout> | undefined

const restoreBatches = computed<BatchInfo[]>(
  () => restorePage.value?.batches ?? zipListing.value?.batches ?? []
)
const restoreWarnings = computed<string[]>(
  () => restorePage.value?.warnings ?? zipListing.value?.warnings ?? []
)
const originalBlockedBatches = computed(() =>
  restoreBatches.value.filter((batch) => batch.verdict !== 'match')
)
const originalBlocked = computed(() => originalBlockedBatches.value.length > 0)
const originalBlockedReason = computed(() =>
  originalBlockedBatches.value
    .map(
      (batch) =>
        `${shortId(batch.batchId)}：${verdictLabels[batch.verdict]}（${batch.verdictReason}）`
    )
    .join('；')
)
const restoreRows = computed(() => restorePage.value?.rows ?? [])
const restoreSelectedCount = computed(() =>
  restoreAllMatching.value ? (restorePage.value?.total ?? 0) : selectedEntryIds.value.length
)
const restoreSelectionText = computed(() => {
  if (!zipListing.value) return ''
  if (restoreAllMatching.value)
    return `已选择全部筛选结果（${formatNumber(restorePage.value?.total ?? 0)} 项）`
  return `已选 ${formatNumber(selectedEntryIds.value.length)} 项 / 共 ${formatNumber(
    restorePage.value?.total ?? 0
  )} 项`
})
const restoreTotalPages = computed(() =>
  Math.max(
    1,
    Math.ceil(
      (restorePage.value?.total ?? 0) / (restorePage.value?.pageSize ?? restoreQuery.value.pageSize)
    )
  )
)
const restoreRangeStart = computed(() => {
  const value = restorePage.value
  if (!value || !value.total) return 0
  return (value.page - 1) * value.pageSize + 1
})
const restoreRangeEnd = computed(() => {
  const value = restorePage.value
  if (!value) return 0
  return Math.min(value.page * value.pageSize, value.total)
})
const restorePageNumbers = computed(() => {
  const numbers: (number | string)[] = []
  for (let current = 1; current <= restoreTotalPages.value; current += 1) {
    if (
      current === 1 ||
      current === restoreTotalPages.value ||
      Math.abs(current - (restorePage.value?.page ?? 1)) <= 1
    )
      numbers.push(current)
    else if (numbers[numbers.length - 1] !== '…') numbers.push('…')
  }
  return numbers
})
const visibleCheckRows = computed(() => (restoreCheck.value?.rows ?? []).slice(0, 200))
const canCheckRestore = computed(
  () =>
    Boolean(zipListing.value) &&
    restoreSelectedCount.value > 0 &&
    !checking.value &&
    !restoring.value &&
    !taskRunning.value &&
    (restoreMode.value === 'original'
      ? !originalBlocked.value
      : Boolean(restoreTarget.value.trim()))
)
const canRestore = computed(() => {
  const check = restoreCheck.value
  if (!check || restoring.value || taskRunning.value) return false
  return check.ok + check.conflicts > 0
})

watch(originalBlocked, (blocked) => {
  if (blocked && restoreMode.value === 'original') restoreMode.value = 'custom'
})

watch(
  () => [
    restoreMode.value,
    restoreConflict.value,
    restoreTarget.value,
    restoreAllMatching.value,
    selectedEntryIds.value.join(','),
    restoreQuery.value.search,
    restoreQuery.value.sort,
    restoreQuery.value.direction,
    restoreQuery.value.page,
    restoreQuery.value.pageSize
  ],
  () => {
    restoreCheck.value = null
  }
)

watch(restoreSearch, () => {
  clearTimeout(restoreSearchTimer)
  restoreSearchTimer = setTimeout(() => {
    void applyRestoreSearch()
  }, 350)
})

async function chooseZip(): Promise<void> {
  if (browsing.value) return
  browsing.value = true
  try {
    const data = await browsePaths('file')
    const path = Array.isArray(data) ? data[0] : data
    if (!path) return
    restoreZipInput.value = path
    await loadZip(path)
  } catch (reason) {
    zipError.value = errorMessage(reason, '无法选择 ZIP 文件。')
  } finally {
    browsing.value = false
  }
}

function openZipPath(): void {
  const path = restoreZipInput.value.trim()
  if (!path) return
  void loadZip(path)
}

async function loadZip(path: string): Promise<void> {
  if (readingZip.value) return
  readingZip.value = true
  zipError.value = ''
  try {
    const result = await cleanupApi().openZip(path)
    if (!result.ok) throw new Error(result.error)
    zipListing.value = result.data
    restoreZipInput.value = result.data.zipPath
    restoreCheck.value = null
    selectedEntryIds.value = []
    restoreAllMatching.value = false
    restoreSearch.value = ''
    restoreQuery.value = { ...restoreQuery.value, page: 1, search: '' }
    if (originalBlocked.value) restoreMode.value = 'custom'
    await loadRestorePage(1)
  } catch (reason) {
    zipListing.value = null
    restorePage.value = null
    zipError.value = errorMessage(reason, '无法读取 ZIP 文件。')
  } finally {
    readingZip.value = false
  }
}

async function loadRestorePage(target?: number): Promise<void> {
  const listing = zipListing.value
  if (!listing) return
  loadingRestore.value = true
  try {
    const result = await cleanupApi().restorePage(listing.zipPath, {
      ...restoreQuery.value,
      page: Math.max(1, target ?? restoreQuery.value.page)
    })
    if (!result.ok) throw new Error(result.error)
    restorePage.value = result.data
    restoreQuery.value.page = result.data.page
  } catch (reason) {
    zipError.value = errorMessage(reason, '读取备份文件列表失败。')
  } finally {
    loadingRestore.value = false
  }
}

async function applyRestoreSearch(): Promise<void> {
  if (!zipListing.value) return
  const next = restoreSearch.value.trim()
  if (next === restoreQuery.value.search) return
  restoreQuery.value.search = next
  restoreQuery.value.page = 1
  await loadRestorePage(1)
  showToast('筛选条件已更新')
}

function setRestoreSort(column: FileSort): void {
  if (restoreQuery.value.sort === column) {
    restoreQuery.value.direction = restoreQuery.value.direction === 'asc' ? 'desc' : 'asc'
  } else {
    restoreQuery.value.sort = column
    restoreQuery.value.direction = column === 'size' || column === 'modified' ? 'desc' : 'asc'
  }
  restoreQuery.value.page = 1
  void loadRestorePage(1)
}

function restoreSortAria(column: FileSort): 'ascending' | 'descending' | 'none' {
  if (restoreQuery.value.sort !== column) return 'none'
  return restoreQuery.value.direction === 'asc' ? 'ascending' : 'descending'
}

function restoreSortIcon(column: FileSort): string {
  if (restoreQuery.value.sort !== column) return 'sort'
  return restoreQuery.value.direction === 'asc' ? 'up' : 'down'
}

function changeRestorePageSize(event: Event): void {
  const size = Number((event.target as HTMLSelectElement).value)
  if (![20, 50, 100].includes(size)) return
  restoreQuery.value.pageSize = size
  restoreQuery.value.page = 1
  void loadRestorePage(1)
}

function goToRestorePage(target: number): void {
  if (target < 1 || target > restoreTotalPages.value) return
  restoreQuery.value.page = target
  void loadRestorePage(target)
}

function isEntrySelected(row: RestoreEntry): boolean {
  return restoreAllMatching.value || selectedEntryIds.value.includes(row.id)
}

function toggleEntry(row: RestoreEntry): void {
  if (restoreAllMatching.value) {
    restoreAllMatching.value = false
    selectedEntryIds.value = (restorePage.value?.rows ?? [])
      .filter((item) => item.id !== row.id)
      .map((item) => item.id)
    showToast('已切换为按文件选择')
    return
  }
  selectedEntryIds.value = selectedEntryIds.value.includes(row.id)
    ? selectedEntryIds.value.filter((id) => id !== row.id)
    : [...selectedEntryIds.value, row.id]
}

function selectRestorePage(selected: boolean): void {
  const ids = (restorePage.value?.rows ?? []).map((row) => row.id)
  restoreAllMatching.value = false
  selectedEntryIds.value = selected
    ? [...new Set([...selectedEntryIds.value, ...ids])]
    : selectedEntryIds.value.filter((id) => !ids.includes(id))
  showToast(selected ? '已选择本页' : '已取消本页选择')
}

function selectRestoreAll(): void {
  restoreAllMatching.value = true
  selectedEntryIds.value = []
  showToast('已选择全部筛选结果')
}

function clearRestoreSelection(): void {
  restoreAllMatching.value = false
  selectedEntryIds.value = []
  showToast('已清空选择')
}

function invertRestoreSelection(): void {
  if (restoreAllMatching.value) {
    restoreAllMatching.value = false
    selectedEntryIds.value = []
    showToast('已取消“全部筛选结果”，请重新选择文件')
    return
  }
  const ids = (restorePage.value?.rows ?? []).map((row) => row.id)
  const next = selectedEntryIds.value.filter((id) => !ids.includes(id))
  for (const id of ids) if (!selectedEntryIds.value.includes(id)) next.push(id)
  selectedEntryIds.value = next
}

async function chooseRestoreTarget(): Promise<void> {
  if (browsing.value) return
  browsing.value = true
  try {
    const data = await browsePaths('directories')
    const path = Array.isArray(data) ? data[0] : data
    if (!path) return
    restoreTarget.value = path
    await persistPreferences({ lastRestoreDirectory: path }, '无法保存还原目录。')
  } catch (reason) {
    showToast(errorMessage(reason, '无法选择还原目录。'))
  } finally {
    browsing.value = false
  }
}

function setRestoreMode(mode: 'original' | 'custom'): void {
  if (mode === 'original' && originalBlocked.value) {
    showToast('存在非本机批次，只能还原到指定目录。')
    return
  }
  restoreMode.value = mode
}

async function changeConflictPolicy(policy: ConflictPolicy): Promise<void> {
  restoreConflict.value = policy
  await persistPreferences({ conflictPolicy: policy }, '无法保存冲突策略。')
}

function buildRestoreRequest(): RestoreRequest | null {
  const listing = zipListing.value
  if (!listing) return null
  const count = restoreAllMatching.value
    ? (restorePage.value?.total ?? 0)
    : selectedEntryIds.value.length
  if (!count) return null
  const entries = restoreAllMatching.value
    ? { all: true as const, query: { ...restoreQuery.value } }
    : [...selectedEntryIds.value]
  const request: RestoreRequest = {
    zipPath: listing.zipPath,
    entries,
    mode: restoreMode.value,
    conflict: restoreConflict.value
  }
  if (restoreMode.value === 'custom') request.targetDirectory = restoreTarget.value.trim()
  return request
}

async function runRestoreCheck(): Promise<void> {
  const request = buildRestoreRequest()
  if (!request) {
    showToast('请先选择要还原的文件。')
    return
  }
  if (request.mode === 'custom' && !request.targetDirectory) {
    showToast('请选择还原目标目录。')
    return
  }
  checking.value = true
  try {
    const result = await cleanupApi().checkRestore(request)
    if (!result.ok) throw new Error(result.error)
    restoreCheck.value = result.data
    showToast(
      `检查完成：可还原 ${formatNumber(result.data.ok)} 项，受阻 ${formatNumber(
        result.data.blocked
      )} 项，冲突 ${formatNumber(result.data.conflicts)} 项`
    )
  } catch (reason) {
    showToast(errorMessage(reason, '检查还原条件失败。'))
  } finally {
    checking.value = false
  }
}

async function startRestore(): Promise<void> {
  const request = buildRestoreRequest()
  if (!request) {
    showToast('请先选择要还原的文件。')
    return
  }
  if (!restoreCheck.value) {
    showToast('请先点击“检查”确认还原条件。')
    return
  }
  if (request.mode === 'custom' && !request.targetDirectory) {
    showToast('请选择还原目标目录。')
    return
  }
  restoring.value = true
  try {
    const result = await cleanupApi().startTask({
      kind: 'restore',
      zipPath: request.zipPath,
      restore: request
    })
    if (!result.ok) throw new Error(result.error)
    beginTask(result.data.taskId, 'restore')
  } catch (reason) {
    showToast(errorMessage(reason, '无法启动还原任务。'))
  } finally {
    restoring.value = false
  }
}

/* -------------------------------- 生命周期 ------------------------------- */

function selectView(value: ViewName): void {
  view.value = value
  errorBanner.value = ''
}

let unsubscribeProgress: (() => void) | undefined
let unsubscribeScan: (() => void) | undefined

onMounted(async () => {
  try {
    const api = cleanupApi()
    unsubscribeProgress = api.onProgress(handleProgress)
    unsubscribeScan = api.onScan(handleScanState)
  } catch (reason) {
    errorBanner.value = errorMessage(reason, '无法连接文件归集服务。')
    return
  }
  await loadPreferences()
  await refreshDrives()
})

onUnmounted(() => {
  disposed = true
  unsubscribeProgress?.()
  unsubscribeScan?.()
  clearTimeout(toastTimeout)
  clearTimeout(searchTimer)
  clearTimeout(restoreSearchTimer)
})
</script>

<template>
  <main class="main-content cleanup-tool">
    <header class="page-header">
      <div class="page-heading">
        <div class="tool-icon"><AppIcon name="archive" :size="24" /></div>
        <div>
          <h1>文件归集</h1>
          <p class="page-description">扫描磁盘文件后备份或清理，也可以从备份 ZIP 还原</p>
        </div>
      </div>
      <div class="page-actions">
        <div class="segmented cleanup-view-switch" role="group" aria-label="视图">
          <button
            v-for="item in viewOptions"
            :key="item.value"
            type="button"
            :aria-pressed="view === item.value"
            :class="{ active: view === item.value }"
            @click="selectView(item.value)"
          >
            {{ item.label }}
          </button>
        </div>
      </div>
    </header>

    <div v-if="errorBanner" class="notice cleanup-notice" role="alert">
      <AppIcon name="alert" :size="16" />
      <span>{{ errorBanner }}</span>
      <button
        v-if="view === 'scan' && scanId"
        class="text-button"
        type="button"
        :disabled="loadingPage"
        @click="refreshScanPage"
      >
        重试
      </button>
    </div>

    <div class="cleanup-body">
      <!-- 视图一：扫描与处理 -->
      <template v-if="view === 'scan'">
        <section class="cleanup-card" aria-label="扫描范围">
          <div class="card-heading">
            <h2>扫描范围</h2>
            <div class="card-heading-actions">
              <span class="card-meta">{{ scopeSummary }}</span>
              <button
                class="button secondary small"
                type="button"
                :disabled="scanning || loadingDrives"
                @click="refreshDrives"
              >
                <AppIcon name="refresh" :size="13" :class="{ spinning: loadingDrives }" />磁盘列表
              </button>
            </div>
          </div>
          <div class="field-row">
            <span class="field-label">文件夹</span>
            <div class="chip-list">
              <span v-for="path in folders" :key="path" class="path-chip" :title="path">
                <span class="path-chip-text">{{ path }}</span>
                <button
                  class="chip-remove"
                  type="button"
                  :aria-label="`移除文件夹 ${path}`"
                  :disabled="scanning"
                  @click="removeFolder(path)"
                >
                  <AppIcon name="close" :size="11" />
                </button>
              </span>
              <span v-if="!folders.length" class="field-empty">未添加文件夹</span>
              <button
                class="text-button inline-add"
                type="button"
                :disabled="scanning || browsing"
                @click="addFolders"
              >
                + 添加文件夹
              </button>
            </div>
          </div>
          <div class="field-row">
            <span class="field-label">磁盘</span>
            <div class="drive-list">
              <label
                v-for="drive in drives"
                :key="drive.root"
                class="drive-item"
                :class="{ active: driveRoots.includes(drive.root), disabled: !drive.fixed }"
              >
                <input
                  type="checkbox"
                  :checked="driveRoots.includes(drive.root)"
                  :disabled="scanning || !drive.fixed"
                  @change="toggleDrive(drive.root)"
                />
                <span class="drive-text">
                  <strong>{{ drive.root }}</strong>
                  <span class="drive-name">{{ drive.label || '本地磁盘' }}</span>
                  <span class="drive-size"
                    >可用 {{ formatBytes(drive.freeBytes) }} / 共
                    {{ formatBytes(drive.totalBytes) }}</span
                  >
                </span>
              </label>
              <span v-if="!drives.length" class="field-empty">{{
                loadingDrives ? '正在读取磁盘…' : '未读取到本地磁盘'
              }}</span>
            </div>
          </div>
          <div class="field-row">
            <span class="field-label">全机扫描</span>
            <div class="field-inline">
              <label class="check-inline">
                <input
                  type="checkbox"
                  :checked="wholeComputer"
                  :disabled="scanning"
                  @change="onWholeComputerChange"
                />扫描全部本地磁盘
              </label>
              <span class="field-note"
                >启用后忽略上面的文件夹与磁盘选择，系统目录与回收站默认排除。</span
              >
            </div>
          </div>
          <div class="field-row">
            <span class="field-label">排除目录</span>
            <div class="chip-list">
              <span
                v-for="path in excludedDirectories"
                :key="path"
                class="path-chip excluded"
                :title="path"
              >
                <span class="path-chip-text">{{ path }}</span>
                <button
                  class="chip-remove"
                  type="button"
                  :aria-label="`移除排除目录 ${path}`"
                  :disabled="scanning"
                  @click="removeExcludeDirectory(path)"
                >
                  <AppIcon name="close" :size="11" />
                </button>
              </span>
              <span v-if="!excludedDirectories.length" class="field-empty">未设置排除目录</span>
              <button
                class="text-button inline-add"
                type="button"
                :disabled="scanning || browsing"
                @click="addExcludeDirectory"
              >
                + 添加排除目录
              </button>
            </div>
          </div>
          <p class="scope-summary">{{ scopeDetail }}</p>
        </section>

        <section class="cleanup-card" aria-label="文件类型">
          <div class="card-heading">
            <h2>文件类型</h2>
            <div class="card-heading-actions">
              <span class="card-meta">{{ typeSummary }}</span>
              <label class="check-inline">
                <input
                  type="checkbox"
                  :checked="allTypes"
                  :disabled="scanning"
                  @change="onAllTypesChange"
                />全部类型
              </label>
              <div class="button-group">
                <button class="button secondary small" type="button" @click="selectAllExtensions">
                  全选
                </button>
                <button class="button secondary small" type="button" @click="clearExtensions">
                  清空
                </button>
                <button class="button secondary small" type="button" @click="invertExtensions">
                  反选
                </button>
              </div>
            </div>
          </div>
          <p class="field-note">
            “全部类型”包含未识别扩展名和无扩展名文件；勾选具体扩展名会自动退出“全部类型”。
          </p>
          <div class="type-groups">
            <div
              v-for="group in extensionGroups"
              :key="group.id"
              class="type-group"
              :class="{ expanded: isGroupExpanded(group.id) }"
            >
              <div class="type-group-head">
                <button
                  class="type-group-check"
                  type="button"
                  role="checkbox"
                  :aria-checked="groupAriaChecked(group)"
                  :aria-label="`选择${group.label}的全部扩展名`"
                  :disabled="scanning"
                  @click="toggleGroup(group)"
                >
                  <span class="check-box" :class="groupCheckClass(group)">
                    <AppIcon v-if="groupCheckClass(group) === 'all'" name="check" :size="10" />
                    <span v-else-if="groupCheckClass(group) === 'some'" class="check-dash"></span>
                  </span>
                </button>
                <button
                  class="type-toggle"
                  type="button"
                  :aria-expanded="isGroupExpanded(group.id)"
                  @click="toggleGroupExpanded(group.id)"
                >
                  <AppIcon :name="isGroupExpanded(group.id) ? 'down' : 'right'" :size="12" />
                  <span class="type-group-label">{{ group.label }}</span>
                  <span class="type-group-count"
                    >{{ groupSelectedCount(group) }} / {{ group.extensions.length }}</span
                  >
                </button>
              </div>
              <div v-if="isGroupExpanded(group.id)" class="extension-chips">
                <button
                  v-for="extension in group.extensions"
                  :key="extension"
                  class="extension-chip"
                  :class="{ selected: isExtensionSelected(extension) }"
                  type="button"
                  :aria-pressed="isExtensionSelected(extension)"
                  :disabled="scanning"
                  @click="toggleExtension(extension)"
                >
                  {{ extension }}
                </button>
              </div>
            </div>
          </div>
          <div class="custom-extension">
            <label class="field-label" for="cleanup-custom-extension">自定义扩展名</label>
            <div class="custom-input-row">
              <input
                id="cleanup-custom-extension"
                v-model="customInput"
                type="text"
                placeholder="例如 xml、.xml、tar.gz，多个用空格分隔"
                autocomplete="off"
                spellcheck="false"
                :disabled="scanning"
                @keydown.enter.prevent="addCustomExtensions"
              />
              <button
                class="button secondary small"
                type="button"
                :disabled="scanning"
                @click="addCustomExtensions"
              >
                添加
              </button>
            </div>
            <p v-if="customError" class="field-error" role="alert">{{ customError }}</p>
            <div class="chip-list">
              <span
                v-for="extension in preferences.customExtensions"
                :key="extension"
                class="extension-chip custom"
                :class="{ selected: isExtensionSelected(extension) }"
              >
                <button
                  class="chip-toggle"
                  type="button"
                  :aria-pressed="isExtensionSelected(extension)"
                  :disabled="scanning"
                  @click="toggleExtension(extension)"
                >
                  {{ extension }}
                </button>
                <button
                  class="chip-remove"
                  type="button"
                  :aria-label="`删除自定义扩展名 ${extension}`"
                  :disabled="scanning"
                  @click="removeCustomExtension(extension)"
                >
                  <AppIcon name="close" :size="10" />
                </button>
              </span>
              <span v-if="!preferences.customExtensions.length" class="field-empty"
                >自定义扩展名会持久保存</span
              >
            </div>
          </div>
          <ul v-if="ambiguityHints.length" class="ambiguity-list" aria-label="扩展名歧义提示">
            <li v-for="hint in ambiguityHints" :key="hint.extension">
              <strong>{{ hint.extension }}</strong
              >{{ hint.text }}
            </li>
          </ul>
        </section>

        <div class="scan-bar">
          <span class="scan-hint" :title="scanning ? (scanState?.current ?? '') : scopeDetail">{{
            scanHint
          }}</span>
          <button
            v-if="scanning"
            class="button secondary"
            type="button"
            :disabled="cancellingScan"
            @click="cancelScanAction"
          >
            {{ cancellingScan ? '正在取消' : '取消扫描' }}
          </button>
          <button v-else class="button primary" type="button" :disabled="!canScan" @click="runScan">
            <AppIcon name="search" :size="15" />{{ scanId ? '重新扫描' : '开始扫描' }}
          </button>
        </div>

        <section v-if="scanId" class="connections-panel results-panel" aria-label="扫描结果">
          <div class="toolbar results-toolbar">
            <div class="search-field">
              <AppIcon name="search" :size="16" />
              <input
                v-model="searchText"
                type="search"
                aria-label="搜索扫描结果"
                placeholder="搜索文件名称或完整路径"
                autocomplete="off"
                spellcheck="false"
              />
              <button
                v-if="searchText"
                class="icon-button clear-search"
                type="button"
                aria-label="清空搜索"
                @click="clearSearch"
              >
                <AppIcon name="close" :size="13" />
              </button>
            </div>
            <div class="filters">
              <div class="segmented" role="group" aria-label="选择文件">
                <button type="button" :disabled="busySelection" @click="selectPageRows(true)">
                  选择本页
                </button>
                <button type="button" :disabled="busySelection" @click="selectAllRows(true)">
                  全部筛选结果
                </button>
                <button type="button" :disabled="busySelection" @click="invertRows">反选</button>
                <button type="button" :disabled="busySelection" @click="clearRows">清空</button>
              </div>
              <div class="select-field page-size-select">
                <select :value="query.pageSize" aria-label="每页条数" @change="changePageSize">
                  <option :value="20">20 条 / 页</option>
                  <option :value="50">50 条 / 页</option>
                  <option :value="100">100 条 / 页</option></select
                ><AppIcon name="down" :size="12" />
              </div>
            </div>
          </div>
          <div class="table-container" :aria-busy="loadingPage">
            <table class="results-table" aria-label="扫描结果">
              <colgroup>
                <col class="check-column" />
                <col class="name-column" />
                <col class="ext-column" />
                <col class="size-column" />
                <col class="path-column" />
                <col class="time-column" />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col">勾选</th>
                  <th scope="col" :aria-sort="sortAria('name')">
                    <button class="sort-button" type="button" @click="setSort('name')">
                      名称<AppIcon :name="sortIcon('name')" :size="11" />
                    </button>
                  </th>
                  <th scope="col">扩展名</th>
                  <th scope="col" class="align-right" :aria-sort="sortAria('size')">
                    <button class="sort-button" type="button" @click="setSort('size')">
                      大小<AppIcon :name="sortIcon('size')" :size="11" />
                    </button>
                  </th>
                  <th scope="col" :aria-sort="sortAria('path')">
                    <button class="sort-button" type="button" @click="setSort('path')">
                      完整路径<AppIcon :name="sortIcon('path')" :size="11" />
                    </button>
                  </th>
                  <th scope="col" :aria-sort="sortAria('modified')">
                    <button class="sort-button" type="button" @click="setSort('modified')">
                      修改时间<AppIcon :name="sortIcon('modified')" :size="11" />
                    </button>
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in pageRows" :key="row.id">
                  <td>
                    <input
                      type="checkbox"
                      :checked="isRowPicked(row)"
                      :aria-label="`勾选 ${row.name}`"
                      :disabled="busySelection || scanning"
                      @change="toggleRow(row)"
                    />
                  </td>
                  <td :title="row.name">{{ row.name }}</td>
                  <td class="mono">{{ row.extension || '—' }}</td>
                  <td class="mono align-right">{{ formatBytes(row.size) }}</td>
                  <td class="path-cell" :title="row.path">{{ row.path }}</td>
                  <td class="mono">{{ formatTime(row.modifiedAt) }}</td>
                </tr>
              </tbody>
            </table>
            <div v-if="!pageRows.length" class="empty-state" role="status">
              <div class="empty-icon">
                <AppIcon
                  :name="loadingPage ? 'refresh' : 'empty'"
                  :size="26"
                  :class="{ spinning: loadingPage }"
                />
              </div>
              <p v-if="loadingPage">正在读取扫描结果…</p>
              <p v-else-if="scanDirty">扫描条件已更改，请重新扫描</p>
              <p v-else-if="query.search">没有匹配“{{ query.search }}”的文件</p>
              <p v-else>没有符合条件的文件</p>
            </div>
          </div>
          <footer class="pagination">
            <div class="pagination-info" aria-live="polite">
              <span
                ><strong>{{ rangeStart }}–{{ rangeEnd }}</strong
                ><span class="range-divider">/</span>共 {{ formatNumber(pageData?.total ?? 0) }} 条
                · {{ formatBytes(pageData?.totalBytes ?? 0) }}</span
              >
              <span class="selection-summary"
                >已选 <strong>{{ formatNumber(selectionFiles) }}</strong> 个 ·
                {{ formatBytes(selectionBytes) }}</span
              >
            </div>
            <nav class="page-controls" aria-label="结果分页">
              <button
                class="page-button"
                type="button"
                :disabled="(pageData?.page ?? 1) === 1"
                aria-label="上一页"
                @click="goToPage((pageData?.page ?? 1) - 1)"
              >
                <AppIcon name="left" :size="15" /></button
              ><template v-for="(number, index) in pageNumbers" :key="index"
                ><span v-if="typeof number === 'string'" class="page-ellipsis">{{ number }}</span
                ><button
                  v-else
                  class="page-button"
                  type="button"
                  :class="{ current: (pageData?.page ?? 1) === number }"
                  :aria-current="(pageData?.page ?? 1) === number ? 'page' : undefined"
                  :aria-label="`第 ${number} 页`"
                  @click="goToPage(number)"
                >
                  {{ number }}
                </button></template
              ><button
                class="page-button"
                type="button"
                :disabled="(pageData?.page ?? 1) === totalPages"
                aria-label="下一页"
                @click="goToPage((pageData?.page ?? 1) + 1)"
              >
                <AppIcon name="right" :size="15" />
              </button>
            </nav>
          </footer>
        </section>

        <section v-if="scanId" class="cleanup-card action-card" aria-label="处理操作">
          <div class="card-heading">
            <h2>处理</h2>
            <span class="card-meta"
              >已选 {{ formatNumber(selectionFiles) }} 个文件 ·
              {{ formatBytes(selectionBytes) }}</span
            >
          </div>
          <div v-if="scanDirty" class="notice inline-notice" role="alert">
            <AppIcon name="alert" :size="15" /><span
              >扫描条件已更改，当前结果与选择不再对应，请重新扫描后再处理。</span
            >
          </div>
          <div class="backup-fields">
            <div class="field-row">
              <span class="field-label">保存目录</span>
              <div class="path-input">
                <input
                  v-model="backupDirectory"
                  type="text"
                  placeholder="选择备份 ZIP 的保存目录"
                  spellcheck="false"
                  :disabled="processing"
                /><button
                  class="icon-button"
                  type="button"
                  aria-label="选择备份保存目录"
                  :disabled="processing || browsing"
                  @click="chooseBackupDirectory"
                >
                  <AppIcon name="folder" :size="16" />
                </button>
              </div>
            </div>
            <div class="field-row">
              <span class="field-label">文件名</span>
              <div class="inline-fields">
                <input
                  v-model="backupFileName"
                  class="file-name-input"
                  type="text"
                  spellcheck="false"
                  :disabled="processing"
                />
                <button
                  class="text-button"
                  type="button"
                  :disabled="processing"
                  @click="resetBackupName"
                >
                  使用默认名称
                </button>
                <label class="check-inline">
                  <input v-model="backupAppend" type="checkbox" :disabled="processing" />追加到已有
                  ZIP
                </label>
              </div>
            </div>
          </div>
          <div class="action-buttons">
            <button
              class="button secondary"
              type="button"
              :disabled="!canProcess"
              @click="requestTask('backup', $event)"
            >
              <AppIcon name="copy" :size="15" />仅备份
            </button>
            <button
              class="button danger"
              type="button"
              :disabled="!canProcess"
              @click="requestTask('delete', $event)"
            >
              <AppIcon name="trash" :size="15" />仅永久删除
            </button>
            <button
              class="button primary"
              type="button"
              :disabled="!canProcess"
              @click="requestTask('backup-delete', $event)"
            >
              <AppIcon name="shield" :size="15" />备份并校验后删除
            </button>
          </div>
          <label class="lock-toggle">
            <input
              type="checkbox"
              :checked="preferences.autoHandleLocks"
              @change="setAutoHandleLocks"
            />
            自动处理占用并强制删除（默认关闭，执行前仍会要求确认受影响程序）
          </label>
          <p class="field-note">
            仅永久删除不进入回收站；备份并校验后删除会逐条校验 ZIP
            中的文件，校验未通过的文件保留在原位。
          </p>
        </section>
      </template>

      <!-- 视图二：备份还原 -->
      <template v-else>
        <section class="cleanup-card" aria-label="选择备份文件">
          <div class="card-heading">
            <h2>备份 ZIP</h2>
            <div class="card-heading-actions">
              <button
                class="button secondary small"
                type="button"
                :disabled="browsing || readingZip"
                @click="chooseZip"
              >
                <AppIcon name="folder" :size="13" />{{ zipListing ? '更换 ZIP' : '选择 ZIP' }}
              </button>
            </div>
          </div>
          <div class="field-row">
            <span class="field-label">ZIP 路径</span>
            <div class="path-input">
              <input
                v-model="restoreZipInput"
                type="text"
                placeholder="选择由 opai 生成的备份 ZIP 文件"
                spellcheck="false"
                :disabled="readingZip"
                @keydown.enter.prevent="openZipPath"
              /><button
                class="icon-button"
                type="button"
                aria-label="打开 ZIP"
                :disabled="readingZip || !restoreZipInput.trim()"
                @click="openZipPath"
              >
                <AppIcon name="arrow" :size="16" />
              </button>
            </div>
          </div>
          <p v-if="zipError" class="field-error" role="alert">{{ zipError }}</p>
          <p v-if="readingZip" class="field-note">正在读取 ZIP 清单…</p>
          <template v-if="zipListing">
            <div class="zip-meta">
              <span class="badge" :class="zipListing.format === 'opai' ? 'good' : 'neutral'">{{
                zipListing.format === 'opai' ? 'opai 备份' : '普通 ZIP'
              }}</span>
              <span>{{ formatNumber(zipListing.totalFiles) }} 个文件</span>
              <span>{{ formatBytes(zipListing.totalBytes) }}</span>
              <span>{{ zipListing.batches.length }} 个批次</span>
            </div>
            <ul v-if="restoreWarnings.length" class="warning-list">
              <li v-for="(warning, index) in restoreWarnings" :key="index">{{ warning }}</li>
            </ul>
            <div v-if="restoreBatches.length" class="batch-list" aria-label="批次机器校验">
              <div
                v-for="batch in restoreBatches"
                :key="batch.batchId"
                class="batch-item"
                :data-verdict="batch.verdict"
              >
                <div class="batch-head">
                  <span class="verdict-badge" :data-verdict="batch.verdict">{{
                    verdictLabels[batch.verdict]
                  }}</span>
                  <span class="batch-id" :title="batch.batchId">{{ shortId(batch.batchId) }}</span>
                  <span class="batch-meta"
                    >{{ batch.machineName || '未知机器' }} · {{ formatTime(batch.createdAt) }}</span
                  >
                  <span class="batch-meta"
                    >{{ formatNumber(batch.files) }} 个文件 · {{ formatBytes(batch.bytes) }}</span
                  >
                  <span class="batch-meta"
                    >{{ crossCheckLabels[batch.hardwareCrossCheck] }} · 凭据{{
                      credentialLabels[batch.credential]
                    }}</span
                  >
                </div>
                <p class="batch-reason">{{ batch.verdictReason }}</p>
              </div>
            </div>
            <p v-else class="field-note">该 ZIP 未包含批次凭据，无法确认来源机器。</p>
          </template>
        </section>

        <section
          v-if="zipListing"
          class="connections-panel restore-files-panel"
          aria-label="备份文件"
        >
          <div class="toolbar results-toolbar">
            <div class="search-field">
              <AppIcon name="search" :size="16" />
              <input
                v-model="restoreSearch"
                type="search"
                aria-label="搜索备份文件"
                placeholder="搜索文件名称或完整路径"
                autocomplete="off"
                spellcheck="false"
              />
              <button
                v-if="restoreSearch"
                class="icon-button clear-search"
                type="button"
                aria-label="清空搜索"
                @click="restoreSearch = ''"
              >
                <AppIcon name="close" :size="13" />
              </button>
            </div>
            <div class="filters">
              <div class="segmented" role="group" aria-label="选择备份文件">
                <button type="button" @click="selectRestorePage(true)">选择本页</button>
                <button type="button" @click="selectRestoreAll">全部筛选结果</button>
                <button type="button" @click="invertRestoreSelection">反选</button>
                <button type="button" @click="clearRestoreSelection">清空</button>
              </div>
              <div class="select-field page-size-select">
                <select
                  :value="restoreQuery.pageSize"
                  aria-label="每页条数"
                  @change="changeRestorePageSize"
                >
                  <option :value="20">20 条 / 页</option>
                  <option :value="50">50 条 / 页</option>
                  <option :value="100">100 条 / 页</option></select
                ><AppIcon name="down" :size="12" />
              </div>
            </div>
          </div>
          <div class="table-container" :aria-busy="loadingRestore">
            <table class="restore-table" aria-label="备份文件列表">
              <colgroup>
                <col class="check-column" />
                <col class="name-column" />
                <col class="ext-column" />
                <col class="size-column" />
                <col class="path-column" />
                <col class="batch-column" />
                <col class="version-column" />
                <col class="time-column" />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col">勾选</th>
                  <th scope="col" :aria-sort="restoreSortAria('name')">
                    <button class="sort-button" type="button" @click="setRestoreSort('name')">
                      名称<AppIcon :name="restoreSortIcon('name')" :size="11" />
                    </button>
                  </th>
                  <th scope="col">扩展名</th>
                  <th scope="col" class="align-right" :aria-sort="restoreSortAria('size')">
                    <button class="sort-button" type="button" @click="setRestoreSort('size')">
                      大小<AppIcon :name="restoreSortIcon('size')" :size="11" />
                    </button>
                  </th>
                  <th scope="col" :aria-sort="restoreSortAria('path')">
                    <button class="sort-button" type="button" @click="setRestoreSort('path')">
                      原路径<AppIcon :name="restoreSortIcon('path')" :size="11" />
                    </button>
                  </th>
                  <th scope="col">批次</th>
                  <th scope="col">版本</th>
                  <th scope="col" :aria-sort="restoreSortAria('modified')">
                    <button class="sort-button" type="button" @click="setRestoreSort('modified')">
                      修改时间<AppIcon :name="restoreSortIcon('modified')" :size="11" />
                    </button>
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in restoreRows" :key="row.id">
                  <td>
                    <input
                      type="checkbox"
                      :checked="isEntrySelected(row)"
                      :aria-label="`勾选 ${row.name}`"
                      @change="toggleEntry(row)"
                    />
                  </td>
                  <td :title="row.name">{{ row.name }}</td>
                  <td class="mono">{{ row.extension || '—' }}</td>
                  <td class="mono align-right">{{ formatBytes(row.size) }}</td>
                  <td class="path-cell" :title="row.path">{{ row.path }}</td>
                  <td>
                    <span class="batch-id" :title="row.batchId ?? ''">{{
                      shortId(row.batchId)
                    }}</span>
                  </td>
                  <td>
                    <span
                      class="version-badge"
                      :title="
                        row.versionOf
                          ? `同一文件的多版本之一：${row.versionOf}`
                          : `第 ${row.version} 个版本`
                      "
                      >v{{ row.version }}</span
                    >
                  </td>
                  <td class="mono">{{ formatTime(row.modifiedAt) }}</td>
                </tr>
              </tbody>
            </table>
            <div v-if="!restoreRows.length" class="empty-state" role="status">
              <div class="empty-icon">
                <AppIcon
                  :name="loadingRestore ? 'refresh' : 'empty'"
                  :size="26"
                  :class="{ spinning: loadingRestore }"
                />
              </div>
              <p v-if="loadingRestore">正在读取备份文件…</p>
              <p v-else-if="restoreQuery.search">没有匹配“{{ restoreQuery.search }}”的文件</p>
              <p v-else>备份中没有文件</p>
            </div>
          </div>
          <footer class="pagination">
            <div class="pagination-info" aria-live="polite">
              <span
                ><strong>{{ restoreRangeStart }}–{{ restoreRangeEnd }}</strong
                ><span class="range-divider">/</span>共
                {{ formatNumber(restorePage?.total ?? 0) }} 条 ·
                {{ formatBytes(restorePage?.totalBytes ?? 0) }}</span
              >
              <span class="selection-summary">{{ restoreSelectionText }}</span>
            </div>
            <nav class="page-controls" aria-label="备份文件分页">
              <button
                class="page-button"
                type="button"
                :disabled="(restorePage?.page ?? 1) === 1"
                aria-label="上一页"
                @click="goToRestorePage((restorePage?.page ?? 1) - 1)"
              >
                <AppIcon name="left" :size="15" /></button
              ><template v-for="(number, index) in restorePageNumbers" :key="index"
                ><span v-if="typeof number === 'string'" class="page-ellipsis">{{ number }}</span
                ><button
                  v-else
                  class="page-button"
                  type="button"
                  :class="{ current: (restorePage?.page ?? 1) === number }"
                  :aria-current="(restorePage?.page ?? 1) === number ? 'page' : undefined"
                  :aria-label="`第 ${number} 页`"
                  @click="goToRestorePage(number)"
                >
                  {{ number }}
                </button></template
              ><button
                class="page-button"
                type="button"
                :disabled="(restorePage?.page ?? 1) === restoreTotalPages"
                aria-label="下一页"
                @click="goToRestorePage((restorePage?.page ?? 1) + 1)"
              >
                <AppIcon name="right" :size="15" />
              </button>
            </nav>
          </footer>
        </section>

        <section v-if="zipListing" class="cleanup-card" aria-label="还原设置">
          <div class="card-heading">
            <h2>还原设置</h2>
            <span class="card-meta">{{ restoreSelectionText }}</span>
          </div>
          <div class="field-row">
            <span class="field-label">还原方式</span>
            <div class="field-inline">
              <div class="segmented" role="group" aria-label="还原方式">
                <button
                  type="button"
                  :class="{ active: restoreMode === 'original' }"
                  :aria-pressed="restoreMode === 'original'"
                  :disabled="originalBlocked"
                  :title="
                    originalBlocked ? '存在非本机批次，不能还原到原位置' : '还原到备份中的原路径'
                  "
                  @click="setRestoreMode('original')"
                >
                  原位置
                </button>
                <button
                  type="button"
                  :class="{ active: restoreMode === 'custom' }"
                  :aria-pressed="restoreMode === 'custom'"
                  @click="setRestoreMode('custom')"
                >
                  指定目录
                </button>
              </div>
              <span v-if="originalBlocked" class="field-note warn-text"
                >原位置不可用：{{ originalBlockedReason }}</span
              >
            </div>
          </div>
          <div v-if="restoreMode === 'custom'" class="field-row">
            <span class="field-label">目标目录</span>
            <div class="path-input">
              <input
                v-model="restoreTarget"
                type="text"
                placeholder="选择接收还原文件的目标目录"
                spellcheck="false"
                :disabled="restoring || taskRunning"
              /><button
                class="icon-button"
                type="button"
                aria-label="选择还原目标目录"
                :disabled="browsing || restoring || taskRunning"
                @click="chooseRestoreTarget"
              >
                <AppIcon name="folder" :size="16" />
              </button>
            </div>
          </div>
          <div class="field-row">
            <span class="field-label">冲突处理</span>
            <div class="field-inline">
              <div class="segmented" role="group" aria-label="冲突策略">
                <button
                  v-for="option in conflictOptions"
                  :key="option.value"
                  type="button"
                  :class="{ active: restoreConflict === option.value }"
                  :aria-pressed="restoreConflict === option.value"
                  :disabled="restoring || taskRunning"
                  @click="changeConflictPolicy(option.value)"
                >
                  {{ option.label }}
                </button>
              </div>
              <span class="field-note">本次还原的全部冲突项统一使用该策略。</span>
            </div>
          </div>
          <div class="action-buttons">
            <span class="field-note"
              >还原前会检查目标位置、批次来源与同名文件；检查结果仅对当前选择有效。</span
            >
            <button
              class="button secondary"
              type="button"
              :disabled="!canCheckRestore"
              @click="runRestoreCheck"
            >
              <AppIcon name="shield" :size="15" />{{ checking ? '检查中' : '检查' }}
            </button>
            <button
              class="button primary"
              type="button"
              :disabled="!canRestore"
              @click="startRestore"
            >
              <AppIcon name="undo" :size="15" />{{ restoring ? '正在启动' : '开始还原' }}
            </button>
          </div>
        </section>

        <section v-if="restoreCheck" class="cleanup-card check-card" aria-label="还原检查结果">
          <div class="card-heading">
            <h2>检查结果</h2>
            <div class="card-heading-actions">
              <span class="badge good">可还原 {{ formatNumber(restoreCheck.ok) }}</span>
              <span class="badge warn">受阻 {{ formatNumber(restoreCheck.blocked) }}</span>
              <span class="badge info">冲突 {{ formatNumber(restoreCheck.conflicts) }}</span>
              <span class="card-meta"
                >{{ restoreCheck.mode === 'original' ? '原位置' : '指定目录' }} · 共
                {{ formatNumber(restoreCheck.total) }} 项</span
              >
            </div>
          </div>
          <ul v-if="restoreCheck.blockedBatches.length" class="warning-list">
            <li v-for="batch in restoreCheck.blockedBatches" :key="batch.batchId">
              批次 {{ shortId(batch.batchId) }}：{{ verdictLabels[batch.verdict] }} ·
              {{ batch.reason }}
            </li>
          </ul>
          <div class="check-rows">
            <div
              v-for="row in visibleCheckRows"
              :key="row.entryId"
              class="check-row"
              :data-status="row.status"
            >
              <span
                class="status-pill"
                :data-status="
                  row.status === 'ok' ? 'ok' : row.status === 'blocked' ? 'failed' : 'skipped'
                "
                >{{ checkStatusLabels[row.status] }}</span
              >
              <span class="check-path" :title="row.path">{{ row.path }}</span>
              <span class="check-reason">{{ row.reasons.join('；') || '—' }}</span>
            </div>
          </div>
          <p v-if="restoreCheck.rows.length > visibleCheckRows.length" class="field-note">
            共 {{ formatNumber(restoreCheck.total) }} 项，仅显示前
            {{ visibleCheckRows.length }} 项。
          </p>
        </section>
      </template>

      <!-- 进度与结果：两个视图共用 -->
      <section
        v-if="progress"
        class="cleanup-card progress-card"
        :class="{ completed: isFinished }"
        aria-label="任务进度"
        aria-live="polite"
      >
        <div class="card-heading">
          <h2>
            <AppIcon v-if="isFinished" name="check" :size="16" />{{ phaseLabels[progress.phase]
            }}<span class="card-meta">{{ taskKindLabels[progress.kind] }}</span>
          </h2>
          <button
            v-if="taskRunning"
            class="text-button"
            type="button"
            :disabled="cancellingTask"
            @click="cancelTask"
          >
            {{ cancellingTask ? '正在取消' : '取消任务' }}
          </button>
        </div>
        <progress :value="progressPercent" max="100" aria-label="任务进度"></progress>
        <div class="progress-detail">
          <span
            >{{ formatNumber(progress.doneFiles) }} /
            {{ formatNumber(progress.files) }} 个文件</span
          >
          <span>{{ formatBytes(progress.doneBytes) }} / {{ formatBytes(progress.bytes) }}</span>
          <span
            >成功 {{ formatNumber(progress.ok) }} · 跳过 {{ formatNumber(progress.skipped) }} · 失败
            {{ formatNumber(progress.failed) }}</span
          >
        </div>
        <p v-if="progress.current" class="current-file" :title="progress.current">
          {{ progress.current }}
        </p>
        <p v-if="progress.message" class="field-note">{{ progress.message }}</p>
        <div v-if="progress.memory" class="memory-samples">
          <span>RSS {{ formatBytes(progress.memory.rss) }}</span>
          <span
            >堆 {{ formatBytes(progress.memory.heapUsed) }} /
            {{ formatBytes(progress.memory.heapTotal) }}</span
          >
          <span>外部 {{ formatBytes(progress.memory.external) }}</span>
          <span :class="{ warning: memoryRatio > 0.85 }"
            >私有 {{ formatBytes(progress.memory.privateBytes) }} / 预算
            {{ formatBytes(progress.memory.budgetBytes) }}</span
          >
          <span>峰值 {{ formatBytes(progress.memory.peakPrivateBytes) }}</span>
        </div>
      </section>

      <section v-if="taskId" class="connections-panel result-panel" aria-label="任务结果">
        <div class="toolbar result-toolbar">
          <div class="result-summary">
            <strong>{{ taskKindLabels[taskKind] }}</strong>
            <span>成功 {{ formatNumber(results?.ok ?? 0) }}</span>
            <span>跳过 {{ formatNumber(results?.skipped ?? 0) }}</span>
            <span>失败 {{ formatNumber(results?.failed ?? 0) }}</span>
            <span v-if="taskResult?.zipPath" class="result-path" :title="taskResult.zipPath">{{
              taskResult.zipPath
            }}</span>
          </div>
          <div class="filters">
            <button
              class="button secondary small"
              type="button"
              :disabled="!taskResult?.zipPath"
              @click="revealZipLocation"
            >
              <AppIcon name="folder" :size="13" />打开 ZIP 位置
            </button>
            <button
              class="button secondary small"
              type="button"
              :disabled="!results?.failed || exporting"
              @click="exportFailures"
            >
              <AppIcon name="text" :size="13" />{{ exporting ? '正在导出' : '导出失败明细' }}
            </button>
            <button
              v-if="needsElevation"
              class="button secondary small"
              type="button"
              @click="restartElevated"
            >
              <AppIcon name="shield" :size="13" />以管理员身份重启
            </button>
            <button
              class="button secondary small"
              type="button"
              :disabled="loadingResults"
              @click="loadResults()"
            >
              <AppIcon name="refresh" :size="13" :class="{ spinning: loadingResults }" />刷新
            </button>
          </div>
        </div>
        <div class="table-container" :aria-busy="loadingResults">
          <table class="result-table" aria-label="任务结果明细">
            <colgroup>
              <col class="status-column" />
              <col class="path-column" />
              <col class="reason-column" />
              <col class="size-column" />
              <col class="lock-column" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">状态</th>
                <th scope="col">文件</th>
                <th scope="col">原因</th>
                <th scope="col" class="align-right">大小</th>
                <th scope="col">占用进程</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in resultRows" :key="`${row.path}-${row.status}`">
                <td>
                  <span class="status-pill" :data-status="row.status">{{
                    resultStatusLabels[row.status]
                  }}</span>
                </td>
                <td class="path-cell" :title="row.path">{{ row.path }}</td>
                <td class="reason-cell">{{ row.reason || '—' }}</td>
                <td class="mono align-right">{{ formatBytes(row.size) }}</td>
                <td>
                  <button
                    v-if="row.lockedBy && row.lockedBy.length"
                    class="text-button"
                    type="button"
                    @click="openLocks(row)"
                  >
                    查看 {{ row.lockedBy.length }} 个
                  </button>
                  <span v-else class="muted">—</span>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="!resultRows.length" class="empty-state" role="status">
            <div class="empty-icon">
              <AppIcon
                :name="loadingResults ? 'refresh' : 'text'"
                :size="26"
                :class="{ spinning: loadingResults }"
              />
            </div>
            <p>{{ taskRunning ? '任务进行中，暂无可显示的结果' : '没有结果明细' }}</p>
          </div>
        </div>
        <footer class="pagination">
          <div class="pagination-info" aria-live="polite">
            <span
              ><strong>{{ resultRangeStart }}–{{ resultRangeEnd }}</strong
              ><span class="range-divider">/</span>共
              {{ formatNumber(results?.total ?? 0) }} 条</span
            >
          </div>
          <nav class="page-controls" aria-label="结果分页">
            <button
              class="page-button"
              type="button"
              :disabled="(results?.page ?? 1) === 1"
              aria-label="上一页"
              @click="goToResultPage((results?.page ?? 1) - 1)"
            >
              <AppIcon name="left" :size="15" /></button
            ><template v-for="(number, index) in resultPageNumbers" :key="index"
              ><span v-if="typeof number === 'string'" class="page-ellipsis">{{ number }}</span
              ><button
                v-else
                class="page-button"
                type="button"
                :class="{ current: (results?.page ?? 1) === number }"
                :aria-current="(results?.page ?? 1) === number ? 'page' : undefined"
                :aria-label="`第 ${number} 页`"
                @click="goToResultPage(number)"
              >
                {{ number }}
              </button></template
            ><button
              class="page-button"
              type="button"
              :disabled="(results?.page ?? 1) === resultTotalPages"
              aria-label="下一页"
              @click="goToResultPage((results?.page ?? 1) + 1)"
            >
              <AppIcon name="right" :size="15" />
            </button>
          </nav>
        </footer>
      </section>
    </div>

    <Transition name="toast"
      ><div v-if="toast" class="toast-message" role="status">
        <AppIcon name="check" :size="17" />{{ toast }}
      </div></Transition
    >

    <dialog
      ref="confirmDialog"
      class="confirm-dialog cleanup-dialog"
      aria-labelledby="cleanup-confirm-title"
      aria-describedby="cleanup-confirm-description"
      @cancel.prevent="closeConfirm"
      @click="handleDialogClick"
    >
      <template v-if="frozen">
        <div class="dialog-header">
          <div class="dialog-icon" :class="{ danger: frozen.kind === 'delete' }">
            <AppIcon :name="frozen.kind === 'delete' ? 'trash' : 'shield'" :size="22" />
          </div>
          <button
            class="icon-button"
            type="button"
            aria-label="关闭"
            :disabled="starting"
            @click="closeConfirm"
          >
            <AppIcon name="close" />
          </button>
        </div>
        <h2 id="cleanup-confirm-title">
          {{ frozen.kind === 'delete' ? '永久删除这些文件？' : '开始处理这些文件？' }}
        </h2>
        <p id="cleanup-confirm-description" class="dialog-description">
          {{ confirmDescription }}
        </p>
        <dl class="confirm-details">
          <div>
            <dt>操作</dt>
            <dd>{{ taskKindLabels[frozen.kind] }}</dd>
          </div>
          <div>
            <dt>文件数量</dt>
            <dd>{{ formatNumber(frozen.files) }} 个</dd>
          </div>
          <div>
            <dt>总大小</dt>
            <dd>{{ formatBytes(frozen.bytes) }}</dd>
          </div>
          <div v-if="frozen.zipPath">
            <dt>目标 ZIP</dt>
            <dd class="mono">{{ frozen.zipPath }}</dd>
          </div>
          <div v-if="frozen.destinationDirectory">
            <dt>保存目录</dt>
            <dd class="mono">{{ frozen.destinationDirectory }}</dd>
          </div>
        </dl>
        <p v-if="frozen.kind === 'delete'" class="dialog-warning">
          <AppIcon name="alert" :size="15" />永久删除不进入回收站，删除后无法撤销。
        </p>
        <p v-if="frozen.kind === 'backup-delete'" class="dialog-warning">
          <AppIcon name="alert" :size="15" />校验失败的文件不会被删除，请根据结果明细逐条确认。
        </p>
        <p v-if="confirmError" class="dialog-error" role="alert">{{ confirmError }}</p>
        <div class="dialog-actions">
          <button
            ref="confirmCancelButton"
            class="button secondary"
            type="button"
            autofocus
            :disabled="starting"
            @click="closeConfirm"
          >
            取消
          </button>
          <button
            class="button"
            :class="frozen.kind === 'delete' ? 'danger' : 'primary'"
            type="button"
            :disabled="starting"
            @click="startFrozenTask"
          >
            {{ starting ? '正在启动' : confirmActionLabel }}
          </button>
        </div>
      </template>
    </dialog>

    <dialog
      ref="locksDialog"
      class="confirm-dialog locks-dialog"
      aria-labelledby="cleanup-locks-title"
      @cancel.prevent="closeLocks"
    >
      <h2 id="cleanup-locks-title">占用文件的进程</h2>
      <p class="dialog-description">
        这些进程正在使用选中的文件。结束进程可能导致未保存的数据丢失，请确认后再操作。
      </p>
      <p v-if="lockTarget" class="lock-target" :title="lockTarget.path">{{ lockTarget.path }}</p>
      <p v-if="lockError" class="dialog-error" role="alert">{{ lockError }}</p>
      <p v-if="loadingLocks" class="field-note">正在读取占用进程…</p>
      <div v-else class="lock-list">
        <label
          v-for="process in locks"
          :key="process.pid"
          class="lock-item"
          :class="{ unsafe: !process.safe }"
        >
          <input
            type="checkbox"
            :checked="isPidSelected(process.pid)"
            :disabled="!process.safe || resolvingLocks"
            @change="togglePid(process.pid)"
          />
          <span class="lock-text">
            <strong
              >{{ process.name }} <span class="mono">PID {{ process.pid }}</span></strong
            >
            <span>启动时间 {{ formatTime(process.startedAt) }}</span>
            <span v-if="process.reason">{{ process.reason }}</span>
            <span v-if="process.files.length" :title="process.files.join('\n')"
              >关联 {{ process.files.length }} 个文件</span
            >
          </span>
        </label>
        <p v-if="!locks.length" class="field-note">没有检测到占用进程。</p>
      </div>
      <div class="dialog-actions">
        <button
          class="button secondary"
          type="button"
          :disabled="resolvingLocks"
          @click="closeLocks"
        >
          关闭
        </button>
        <button
          class="button secondary"
          type="button"
          :disabled="loadingLocks || resolvingLocks"
          @click="refreshLocks"
        >
          {{ loadingLocks ? '读取中' : '重新检查' }}
        </button>
        <button
          class="button danger"
          type="button"
          :disabled="!selectedPids.length || resolvingLocks"
          @click="resolveLocksAction"
        >
          {{ resolvingLocks ? '正在结束' : `结束选中进程（${selectedPids.length}）` }}
        </button>
      </div>
    </dialog>
  </main>
</template>

<style scoped>
.cleanup-tool .page-header {
  flex-shrink: 0;
}
.page-description {
  margin: 5px 0 0;
  color: #74818a;
  font-size: 12px;
}
.cleanup-view-switch button {
  min-width: 88px;
}
.cleanup-notice {
  flex-shrink: 0;
}
.cleanup-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding-right: 4px;
  padding-bottom: 3px;
}
.cleanup-card {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 18px 20px;
  border: 1px solid #e1e7eb;
  border-radius: 11px;
  background: #fff;
  box-shadow: 0 3px 12px #29394a03;
}
.card-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.card-heading h2 {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}
.card-heading-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.card-meta {
  color: #8d9aa4;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.button.small {
  min-height: 28px;
  padding: 0 10px;
  gap: 5px;
  font-size: 11px;
}
.button-group {
  display: flex;
  gap: 6px;
}
.field-row {
  display: grid;
  grid-template-columns: 62px minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}
.field-label {
  color: #6a7a86;
  font-size: 12px;
  line-height: 26px;
}
.field-inline {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
  min-width: 0;
}
.field-note {
  margin: 0;
  color: #98a3ab;
  font-size: 11px;
  line-height: 1.7;
}
.field-error {
  margin: 0;
  color: #bd4c4c;
  font-size: 11px;
  line-height: 1.7;
}
.field-empty {
  color: #a3adb5;
  font-size: 12px;
}
.warn-text {
  color: #a4761f;
}
.check-inline {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: #5f6f7b;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}
.cleanup-tool input[type='checkbox'] {
  width: 14px;
  height: 14px;
  margin: 0;
  accent-color: var(--accent);
}
.chip-list {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}
.path-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  max-width: 100%;
  padding: 2px 3px 2px 8px;
  border-radius: 5px;
  background: #f2f6f6;
  color: #4a5b66;
  font-family: Consolas, 'SFMono-Regular', monospace;
  font-size: 11px;
}
.path-chip.excluded {
  background: #fbf5ea;
  color: #8a6f3f;
}
.path-chip-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chip-remove {
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  border-radius: 3px;
  background: transparent;
  color: #93a1aa;
}
.chip-remove:hover {
  background: #e4ecec;
  color: #bd5555;
}
.inline-add {
  padding: 2px 0;
}
.drive-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 8px;
}
.drive-item {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 8px 10px;
  border: 1px solid #e9edf0;
  border-radius: 7px;
  background: #fafbfc;
  cursor: pointer;
  min-width: 0;
}
.drive-item.active {
  border-color: #9fd0cb;
  background: #f0f8f7;
}
.drive-item.disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.drive-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.drive-text strong {
  color: #40525e;
  font-size: 12px;
}
.drive-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #7c8a94;
  font-size: 11px;
}
.drive-size {
  color: #97a3ac;
  font-size: 10px;
}
.scope-summary {
  margin: 0;
  padding: 8px 11px;
  border-radius: 6px;
  background: #f8fafb;
  color: #7b8a95;
  font-size: 11px;
  line-height: 1.7;
  overflow-wrap: anywhere;
}
.type-groups {
  display: flex;
  flex-direction: column;
  border: 1px solid #eef1f3;
  border-radius: 8px;
  overflow: hidden;
}
.type-group + .type-group {
  border-top: 1px solid #eef1f3;
}
.type-group-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  background: #fbfcfc;
}
.type-group.expanded .type-group-head {
  background: #f5f9f9;
}
.type-toggle {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  padding: 4px 0;
  border: 0;
  background: transparent;
  color: #4f606c;
  font-size: 12px;
  text-align: left;
}
.type-group-label {
  font-weight: 500;
}
.type-group-count {
  color: #96a2ab;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.type-group-check {
  padding: 2px;
  border: 0;
  background: transparent;
}
.check-box {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  border: 1px solid #cfd8de;
  border-radius: 4px;
  background: #fff;
  color: #fff;
}
.check-box.all {
  border-color: var(--accent);
  background: var(--accent);
}
.check-box.some {
  border-color: #7bbcb8;
  background: var(--accent-soft);
  color: var(--accent);
}
.check-dash {
  width: 7px;
  height: 2px;
  border-radius: 1px;
  background: currentColor;
}
.extension-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 10px 12px 12px;
  border-top: 1px dashed #eef1f3;
}
.extension-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid #e3e8ec;
  border-radius: 5px;
  background: #fff;
  color: #73808a;
  font-family: Consolas, 'SFMono-Regular', monospace;
  font-size: 11px;
}
.extension-chip:hover {
  border-color: #9fd0cb;
  color: var(--accent);
}
.extension-chip.selected {
  border-color: #9fd0cb;
  background: var(--accent-soft);
  color: var(--accent);
}
.extension-chip.custom {
  padding: 0 3px 0 8px;
}
.chip-toggle {
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
}
.custom-extension {
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.custom-extension .field-label {
  line-height: 1.4;
}
.custom-input-row {
  display: flex;
  align-items: center;
  gap: 9px;
}
.cleanup-card input[type='text'] {
  height: 34px;
  padding: 0 10px;
  border: 1px solid #e0e6ea;
  border-radius: 6px;
  outline: none;
  background: #fff;
  color: #43545f;
  font-size: 12px;
}
.cleanup-card input[type='text']:focus {
  border-color: #68b3af;
  box-shadow: 0 0 0 3px #087f800b;
}
.cleanup-card input[type='text']:disabled {
  background: #fafcfc;
  color: #98a3ab;
}
.custom-input-row input[type='text'] {
  flex: 1;
  min-width: 180px;
}
.path-input {
  position: relative;
  min-width: 0;
}
.path-input input[type='text'] {
  width: 100%;
  padding-right: 40px;
  font-family: Consolas, 'SFMono-Regular', monospace;
  font-size: 11px;
}
.path-input .icon-button {
  position: absolute;
  top: 4px;
  right: 5px;
  color: #8ca0a7;
}
.ambiguity-list {
  margin: 0;
  padding: 9px 12px 9px 26px;
  border: 1px solid #f0e4c6;
  border-radius: 7px;
  background: #fffbf0;
  color: #8f6f2b;
  font-size: 11px;
  line-height: 1.75;
}
.ambiguity-list strong {
  margin-right: 6px;
  font-family: Consolas, 'SFMono-Regular', monospace;
}
.scan-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-shrink: 0;
  padding: 11px 20px;
  border: 1px solid #e1e7eb;
  border-radius: 11px;
  background: #fff;
}
.scan-hint {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #7d8a94;
  font-size: 12px;
}
.results-panel,
.restore-files-panel,
.result-panel {
  flex: 0 0 auto;
  min-height: 340px;
  max-height: 560px;
}
.results-toolbar,
.result-toolbar {
  flex-wrap: wrap;
  gap: 14px;
  padding: 14px 20px;
}
.results-toolbar .search-field {
  max-width: 330px;
}
.results-table {
  min-width: 900px;
}
.restore-table {
  min-width: 1040px;
}
.result-table {
  min-width: 760px;
}
.results-table td,
.restore-table td,
.result-table td {
  height: 40px;
}
.check-column {
  width: 54px;
}
.name-column {
  width: 21%;
}
.ext-column {
  width: 82px;
}
.size-column {
  width: 94px;
}
.path-column {
  width: auto;
}
.time-column {
  width: 134px;
}
.batch-column {
  width: 100px;
}
.version-column {
  width: 66px;
}
.status-column {
  width: 72px;
}
.reason-column {
  width: 27%;
}
.lock-column {
  width: 88px;
}
.path-cell {
  overflow: hidden;
  text-overflow: ellipsis;
  color: #74838f;
  font-family: Consolas, 'SFMono-Regular', monospace;
  font-size: 11px;
}
.selection-summary {
  color: #6d7d88;
  font-size: 12px;
  white-space: nowrap;
}
.selection-summary strong {
  color: var(--accent);
  font-weight: 600;
}
.action-card .field-label {
  line-height: 34px;
}
.backup-fields {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.inline-fields {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  min-width: 0;
}
.file-name-input {
  flex: 1;
  min-width: 240px;
  font-family: Consolas, 'SFMono-Regular', monospace;
}
.action-buttons {
  display: flex;
  align-items: center;
  gap: 9px;
  flex-wrap: wrap;
  padding-top: 13px;
  border-top: 1px solid var(--line);
}
.action-buttons .field-note {
  flex: 1;
  min-width: 220px;
}
.inline-notice {
  margin: 0;
}
.progress-card progress {
  width: 100%;
  height: 6px;
  border: 0;
  border-radius: 4px;
  accent-color: var(--accent);
}
.progress-card progress::-webkit-progress-bar {
  border-radius: 4px;
  background: #eef2f3;
}
.progress-card progress::-webkit-progress-value {
  border-radius: 4px;
  background: #369c92;
}
.progress-detail {
  display: flex;
  gap: 20px;
  flex-wrap: wrap;
  color: #75838d;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.memory-samples {
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
  padding: 8px 11px;
  border-radius: 6px;
  background: #f8fafb;
  color: #8794a0;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.memory-samples .warning {
  color: #b4762c;
}
.progress-card.completed .card-heading h2 {
  color: #2f8069;
}
.result-summary {
  display: flex;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
  min-width: 0;
  color: #73808a;
  font-size: 12px;
}
.result-summary strong {
  color: #4e5f6a;
  font-weight: 600;
}
.result-path {
  max-width: 420px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #8d9aa4;
  font-family: Consolas, 'SFMono-Regular', monospace;
  font-size: 11px;
}
.status-pill {
  display: inline-block;
  padding: 3px 7px;
  border-radius: 5px;
  background: #eef1f3;
  color: #576572;
  font-size: 11px;
}
.status-pill[data-status='ok'] {
  background: #e8f4f1;
  color: #126c5a;
}
.status-pill[data-status='skipped'] {
  background: #f1f3f6;
  color: #7b8794;
}
.status-pill[data-status='failed'] {
  background: #fceeed;
  color: #b04a43;
}
.reason-cell {
  overflow: hidden;
  color: #7c8a94;
  font-size: 11px;
}
.zip-meta {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
  color: #6d7d88;
  font-size: 12px;
}
.badge {
  padding: 3px 8px;
  border-radius: 5px;
  background: #eef1f3;
  color: #576572;
  font-size: 11px;
}
.badge.good {
  background: #e8f4f1;
  color: #126c5a;
}
.badge.warn {
  background: #fcf3df;
  color: #82622d;
}
.badge.info {
  background: #eef5fb;
  color: #4788b2;
}
.warning-list {
  margin: 0;
  max-height: 130px;
  overflow: auto;
  padding: 9px 12px 9px 26px;
  border: 1px solid #f0e4c6;
  border-radius: 7px;
  background: #fffbf0;
  color: #8f6f2b;
  font-size: 11px;
  line-height: 1.75;
}
.batch-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.batch-item {
  padding: 10px 12px;
  border: 1px solid #e9edf0;
  border-left-width: 3px;
  border-radius: 7px;
  background: #fafbfc;
}
.batch-item[data-verdict='match'] {
  border-left-color: #46a58b;
}
.batch-item[data-verdict='mismatch'] {
  border-left-color: #c44848;
}
.batch-item[data-verdict='unconfirmed'] {
  border-left-color: #d0a03c;
}
.batch-item[data-verdict='invalid'] {
  border-left-color: #9aa4ac;
}
.batch-head {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.verdict-badge {
  padding: 2px 7px;
  border-radius: 4px;
  background: #eef1f3;
  color: #576572;
  font-size: 11px;
}
.verdict-badge[data-verdict='match'] {
  background: #e8f4f1;
  color: #126c5a;
}
.verdict-badge[data-verdict='mismatch'] {
  background: #fceeed;
  color: #b04a43;
}
.verdict-badge[data-verdict='unconfirmed'] {
  background: #fcf3df;
  color: #82622d;
}
.verdict-badge[data-verdict='invalid'] {
  background: #f1f3f6;
  color: #6f7c88;
}
.batch-id {
  color: #6d7d88;
  font-family: Consolas, 'SFMono-Regular', monospace;
  font-size: 11px;
}
.batch-meta {
  color: #8d9aa4;
  font-size: 11px;
}
.batch-reason {
  margin: 6px 0 0;
  color: #7c8a94;
  font-size: 11px;
  line-height: 1.7;
}
.version-badge {
  display: inline-block;
  padding: 2px 6px;
  border-radius: 4px;
  background: #f1f5f6;
  color: #5c6c78;
  font-family: Consolas, 'SFMono-Regular', monospace;
  font-size: 11px;
}
.check-rows {
  display: flex;
  flex-direction: column;
  max-height: 320px;
  overflow: auto;
  border: 1px solid #eef1f3;
  border-radius: 7px;
}
.check-row {
  display: grid;
  grid-template-columns: 70px minmax(0, 1.4fr) minmax(0, 1fr);
  gap: 12px;
  align-items: center;
  padding: 7px 12px;
  border-bottom: 1px solid #f2f5f6;
  font-size: 11px;
}
.check-row:last-child {
  border-bottom: 0;
}
.check-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #66757f;
  font-family: Consolas, 'SFMono-Regular', monospace;
}
.check-reason {
  color: #8d9aa4;
}
.cleanup-dialog {
  width: 480px;
  max-height: calc(100% - 36px);
  overflow: auto;
}
.confirm-details {
  display: flex;
  flex-direction: column;
  max-height: 220px;
  overflow: auto;
  margin: 0;
  padding: 12px 14px;
  border: 1px solid #edf0f2;
  border-radius: 8px;
  background: #fafbfc;
  user-select: text;
}
.confirm-details div {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  padding: 5px 0;
}
.confirm-details dd {
  text-align: right;
  white-space: pre-wrap;
}
.dialog-warning {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 14px 0 0;
  padding: 9px 12px;
  border-radius: 6px;
  background: #fdf3f2;
  color: #b04a43;
  font-size: 12px;
  line-height: 1.6;
}
.dialog-icon.danger {
  background: #fcf0ef;
}
.locks-dialog {
  width: 640px;
  max-width: calc(100% - 40px);
  max-height: calc(100% - 36px);
  overflow: auto;
}
.lock-target {
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #7c8a94;
  font-family: Consolas, 'SFMono-Regular', monospace;
  font-size: 11px;
}
.lock-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 300px;
  overflow: auto;
}
.lock-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 9px 11px;
  border: 1px solid #eef1f3;
  border-radius: 7px;
  background: #fbfcfc;
  cursor: pointer;
}
.lock-item.unsafe {
  background: #fcf7f7;
  border-color: #f0dedd;
}
.lock-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  color: #7c8a94;
  font-size: 11px;
}
.lock-text strong {
  display: flex;
  gap: 8px;
  color: #4f606c;
  font-size: 12px;
  font-weight: 500;
}
@media (max-width: 1000px) {
  .cleanup-body {
    padding-right: 0;
  }
  .field-row {
    grid-template-columns: 56px minmax(0, 1fr);
    gap: 10px;
  }
  .cleanup-card {
    padding: 16px;
  }
  .results-toolbar,
  .result-toolbar,
  .scan-bar {
    padding: 12px 16px;
  }
  .result-path {
    max-width: 240px;
  }
}
.lock-toggle {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 10px 0 0;
  color: #66757f;
  font-size: 12px;
  cursor: pointer;
}
.lock-toggle input {
  width: 15px;
  height: 15px;
  accent-color: var(--accent);
}
</style>
