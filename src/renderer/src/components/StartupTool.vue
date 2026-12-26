<script setup lang="ts">
import {
  computed,
  nextTick,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  reactive,
  ref,
  watch
} from 'vue'
import type {
  StartupEntry,
  StartupScope,
  StartupServiceEntry,
  StartupServicesSnapshot,
  StartupSnapshot,
  StartupSource,
  StartupStatus
} from '../../../shared/startup'
import AppIcon from './AppIcon.vue'

type Category = 'startup' | 'service' | 'task'
type ToolEntry = StartupEntry | StartupServiceEntry
type SortColumn = 'name' | 'status' | 'startType'
type EntryAction = 'reveal' | 'command' | 'location'
type ServiceStartType = StartupServiceEntry['startType']
type ServiceState = StartupServiceEntry['state']
interface CategoryFilters {
  query: string
  source: StartupSource | ''
  scope: StartupScope | ''
  status: StartupStatus | ServiceState | ''
  startType: ServiceStartType | 'automaticAll' | ''
  sortBy: SortColumn
  ascending: boolean
}
const sourceLabels: Record<StartupSource, string> = {
  run: '注册表 Run',
  folder: '启动文件夹',
  runOnce: '注册表 RunOnce',
  task: '计划任务'
}
const scopeLabels: Record<StartupScope, string> = {
  user: '当前用户',
  machine: '所有用户',
  unknown: '未知'
}
const statusLabels: Record<StartupStatus, string> = {
  enabled: '已启用',
  disabled: '已禁用',
  unknown: '状态未知'
}
const startTypeLabels: Record<ServiceStartType, string> = {
  automatic: '自动',
  delayedAutomatic: '自动（延迟）',
  manual: '手动',
  disabled: '已禁用',
  unknown: '未知'
}
const serviceStateLabels: Record<ServiceState, string> = {
  running: '运行中',
  stopped: '已停止',
  paused: '已暂停',
  starting: '正在启动',
  stopping: '正在停止',
  pausing: '正在暂停',
  resuming: '正在恢复',
  unknown: '未知'
}
const categoryLabels: Record<Category, string> = {
  startup: '启动项',
  service: '服务项',
  task: '计划任务'
}
const statusOrder: Record<StartupStatus | ServiceState, number> = {
  enabled: 0,
  disabled: 1,
  running: 0,
  starting: 1,
  resuming: 2,
  paused: 3,
  pausing: 4,
  stopping: 5,
  stopped: 6,
  unknown: 7
}
const startTypeOrder: Record<ServiceStartType, number> = {
  automatic: 0,
  delayedAutomatic: 1,
  manual: 2,
  disabled: 3,
  unknown: 4
}
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
function defaultFilters(): CategoryFilters {
  return {
    query: '',
    source: '',
    scope: '',
    status: '',
    startType: '',
    sortBy: 'name',
    ascending: true
  }
}
const category = ref<Category>('startup')
const filters = reactive<Record<Category, CategoryFilters>>({
  startup: defaultFilters(),
  service: { ...defaultFilters(), startType: 'automaticAll' },
  task: defaultFilters()
})
const activeFilters = computed(() => filters[category.value])
const snapshot = ref<StartupSnapshot | null>(null)
const servicesSnapshot = ref<StartupServicesSnapshot | null>(null)
const startupLoading = ref(false)
const servicesLoading = ref(false)
const startupLoadError = ref('')
const servicesLoadError = ref('')
const changing = ref(false)
const revealing = ref(false)
const copying = ref(false)
const dialogError = ref('')
const actionError = ref('')
const feedback = ref('')
const selected = ref<ToolEntry | null>(null)
const dialogMode = ref<'details' | 'confirm'>('details')
const dialog = ref<HTMLDialogElement>()
const dismissButton = ref<HTMLButtonElement>()
const searchInput = ref<HTMLInputElement>()
const listPane = ref<HTMLElement>()
const menuEntry = ref<ToolEntry | null>(null)
const menu = ref<HTMLElement>()
const menuPosition = ref({ top: '0px', left: '0px' })
let actionTrigger: HTMLElement | null = null
let menuTrigger: HTMLElement | null = null
const startupEntries = computed(() => snapshot.value?.entries ?? [])
const serviceEntries = computed(() => servicesSnapshot.value?.entries ?? [])
const allEntries = computed<ToolEntry[]>(() => [...startupEntries.value, ...serviceEntries.value])
const entriesById = computed(
  () => new Map<string, ToolEntry>(allEntries.value.map((entry) => [entry.id, entry]))
)
const categoryEntries = computed<ToolEntry[]>(() =>
  category.value === 'service'
    ? serviceEntries.value
    : startupEntries.value.filter((entry) =>
        category.value === 'task' ? entry.source === 'task' : entry.source !== 'task'
      )
)
const categories = computed(() =>
  (['startup', 'service', 'task'] as const).map((value) => ({
    value,
    label: categoryLabels[value],
    count:
      value === 'service'
        ? servicesSnapshot.value
          ? serviceEntries.value.length
          : null
        : snapshot.value
          ? startupEntries.value.filter((entry) =>
              value === 'task' ? entry.source === 'task' : entry.source !== 'task'
            ).length
          : null
  }))
)
const loading = computed(() =>
  category.value === 'service' ? servicesLoading.value : startupLoading.value
)
const loadError = computed(() =>
  category.value === 'service' ? servicesLoadError.value : startupLoadError.value
)
const hasSnapshot = computed(() =>
  Boolean(category.value === 'service' ? servicesSnapshot.value : snapshot.value)
)
const warnings = computed(() =>
  category.value === 'service'
    ? (servicesSnapshot.value?.warnings ?? [])
    : (snapshot.value?.warnings ?? [])
)
const filtered = computed(() => {
  const filter = activeFilters.value
  const needle = filter.query.trim().toLocaleLowerCase()
  return categoryEntries.value
    .filter((entry) => {
      if (entry.source === 'service') {
        if (filter.startType === 'automaticAll') {
          if (entry.startType !== 'automatic' && entry.startType !== 'delayedAutomatic')
            return false
        } else if (filter.startType && entry.startType !== filter.startType) return false
        if (filter.status && entry.state !== filter.status) return false
      } else {
        if (category.value === 'startup' && filter.source && entry.source !== filter.source)
          return false
        if (filter.scope && entry.scope !== filter.scope) return false
        if (filter.status && entry.status !== filter.status) return false
      }
      return (
        !needle ||
        [
          entry.name,
          entry.displayName,
          entry.description,
          entry.command,
          entry.location,
          entry.targetPath,
          entry.source !== 'service' ? entry.trigger : null
        ].some((value) => value?.toLocaleLowerCase().includes(needle))
      )
    })
    .sort((left, right) => {
      let difference = 0
      if (filter.sortBy === 'status') {
        difference =
          statusOrder[left.source === 'service' ? left.state : left.status] -
          statusOrder[right.source === 'service' ? right.state : right.status]
      } else if (
        filter.sortBy === 'startType' &&
        left.source === 'service' &&
        right.source === 'service'
      ) {
        difference = startTypeOrder[left.startType] - startTypeOrder[right.startType]
      }
      if (!difference) difference = collator.compare(primaryName(left), primaryName(right))
      if (!difference) difference = collator.compare(left.name, right.name)
      if (!difference) difference = left.id.localeCompare(right.id)
      return filter.ascending ? difference : -difference
    })
})
const hasFilters = computed(() => {
  const filter = activeFilters.value
  return Boolean(
    filter.query.trim() ||
    filter.status ||
    (category.value === 'service' ? filter.startType : filter.scope) ||
    (category.value === 'startup' && filter.source)
  )
})
const actionLabel = computed(() =>
  selected.value?.source !== 'service' && selected.value?.status === 'disabled' ? '恢复' : '禁用'
)
const dialogTitle = computed(() =>
  dialogMode.value === 'confirm'
    ? actionLabel.value + (selected.value?.source === 'task' ? '计划任务' : '启动项')
    : selected.value?.source === 'service'
      ? '服务详情'
      : selected.value?.source === 'task'
        ? '计划任务详情'
        : '启动项详情'
)

function primaryName(entry: ToolEntry): string {
  return entry.source === 'task' ? entry.name : entry.displayName?.trim() || entry.name
}
function secondaryText(entry: ToolEntry): string | null {
  if (entry.source === 'service' && entry.name !== primaryName(entry)) return entry.name
  const description = entry.description?.trim()
  if (!description || /^(登录|登陆|用户登录|开机启动|启动项|logon|login)$/i.test(description))
    return null
  const normalized = (value: string): string =>
    value.replace(/[\s，。,:：;；._-]/g, '').toLowerCase()
  if (
    normalized(description) === normalized(primaryName(entry)) ||
    normalized(description) === normalized(entry.name)
  )
    return null
  return description
}
function clearFilters(): void {
  Object.assign(activeFilters.value, defaultFilters())
}
function setSort(column: SortColumn): void {
  const filter = activeFilters.value
  if (filter.sortBy === column) filter.ascending = !filter.ascending
  else {
    filter.sortBy = column
    filter.ascending = true
  }
}
function sortState(column: SortColumn): 'ascending' | 'descending' | 'none' {
  return activeFilters.value.sortBy === column
    ? activeFilters.value.ascending
      ? 'ascending'
      : 'descending'
    : 'none'
}
function sortIcon(column: SortColumn): string {
  return activeFilters.value.sortBy === column
    ? activeFilters.value.ascending
      ? 'up'
      : 'down'
    : 'sort'
}
function onTabKey(event: KeyboardEvent, index: number): void {
  const tabs = categories.value
  let next = index
  if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
  else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = tabs.length - 1
  else return
  if (changing.value) return
  event.preventDefault()
  category.value = tabs[next].value
  const buttons = (event.currentTarget as HTMLElement).parentElement?.querySelectorAll<HTMLElement>(
    '[role="tab"]'
  )
  buttons?.[next]?.focus()
}
function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback
}

// Keep caches across filters and categories; each scan invalidates only its own source.
const icons = ref(new Map<string, string | null>())
const decodedIcons = new Map<string, string>()
const resolvedIconGenerations = new Map<string, number>()
const pendingIcons = new Map<string, { entry: ToolEntry; generation: number }>()
const requestedIcons = new Set<string>()
const iconGenerations = { startup: 0, service: 0 }
let iconObserver: IntersectionObserver | null = null
let activeIconRequests = 0
let iconsActive = false
let disposed = false
function iconDomain(entry: ToolEntry): 'startup' | 'service' {
  return entry.source === 'service' ? 'service' : 'startup'
}
function iconKey(entry: ToolEntry): string {
  return JSON.stringify([entry.id, entry.targetPath])
}
function iconFor(entry: ToolEntry): string | null {
  return icons.value.get(iconKey(entry)) ?? null
}
function hasFreshIcon(entry: ToolEntry): boolean {
  return resolvedIconGenerations.get(iconKey(entry)) === iconGenerations[iconDomain(entry)]
}
function iconDecoded(entry: ToolEntry, event: Event): void {
  const image = event.target as HTMLImageElement
  const key = iconKey(entry)
  const data = icons.value.get(key)
  if (
    data &&
    image.naturalWidth > 0 &&
    image.getAttribute('src') === data &&
    isCurrentIcon(entry, key)
  )
    decodedIcons.set(key, data)
}
function iconFailed(entry: ToolEntry, event: Event): void {
  const key = iconKey(entry)
  if (
    (event.target as HTMLImageElement).getAttribute('src') !== icons.value.get(key) ||
    !isCurrentIcon(entry, key)
  )
    return
  decodedIcons.delete(key)
  icons.value.set(key, null)
}
function isCurrentIcon(entry: ToolEntry, key: string): boolean {
  const current = entriesById.value.get(entry.id)
  return Boolean(current && iconKey(current) === key)
}
async function loadIcon(
  entry: ToolEntry,
  key: string,
  generation: number,
  request: string
): Promise<void> {
  let data: string | null = null
  try {
    const result = await window.api.startup.icon(entry.id)
    if (result.ok && result.data?.startsWith('data:image/png;base64,')) data = result.data
  } catch {
    // Icons are optional; retain the same fallback when a file cannot be read.
  }
  if (!disposed && generation === iconGenerations[iconDomain(entry)] && isCurrentIcon(entry, key)) {
    if (!data || icons.value.get(key) !== data) decodedIcons.delete(key)
    icons.value.set(key, data)
    resolvedIconGenerations.set(key, generation)
  }
  requestedIcons.delete(request)
  activeIconRequests -= 1
  drainIconQueue()
}
function drainIconQueue(): void {
  if (!iconsActive || disposed) return
  while (activeIconRequests < 4 && pendingIcons.size) {
    const [key, pending] = pendingIcons.entries().next().value!
    pendingIcons.delete(key)
    if (
      pending.generation !== iconGenerations[iconDomain(pending.entry)] ||
      hasFreshIcon(pending.entry) ||
      !isCurrentIcon(pending.entry, key)
    )
      continue
    const request = pending.generation + ':' + key
    if (requestedIcons.has(request)) continue
    requestedIcons.add(request)
    activeIconRequests += 1
    void loadIcon(pending.entry, key, pending.generation, request)
  }
}
function requestIcon(entry: ToolEntry): void {
  if (!iconsActive || disposed) return
  const key = iconKey(entry)
  const generation = iconGenerations[iconDomain(entry)]
  if (hasFreshIcon(entry) || pendingIcons.has(key) || requestedIcons.has(generation + ':' + key))
    return
  pendingIcons.set(key, { entry, generation })
  drainIconQueue()
}
function observeIcons(): void {
  iconObserver?.disconnect()
  pendingIcons.clear()
  if (!iconsActive || disposed || !listPane.value) return
  if (!iconObserver) {
    iconObserver = new IntersectionObserver(
      (observations) => {
        for (const observation of observations) {
          if (!observation.isIntersecting || !observation.target.isConnected) continue
          iconObserver?.unobserve(observation.target)
          const id = (observation.target as HTMLElement).dataset.entryId
          const entry = id ? entriesById.value.get(id) : undefined
          if (entry) requestIcon(entry)
        }
      },
      { root: listPane.value, rootMargin: '160px 0px' }
    )
  }
  for (const element of listPane.value.querySelectorAll<HTMLElement>(
    '.entry-icon[data-entry-id]'
  )) {
    const entry = entriesById.value.get(element.dataset.entryId ?? '')
    if (entry && !hasFreshIcon(entry)) iconObserver.observe(element)
  }
  if (selected.value) requestIcon(selected.value)
}
function updateIconCache(domain: 'startup' | 'service', refreshIcons: boolean): void {
  iconObserver?.disconnect()
  pendingIcons.clear()
  if (refreshIcons) iconGenerations[domain] += 1
  const currentEntries = new Map(allEntries.value.map((entry) => [iconKey(entry), entry]))
  for (const [key, data] of icons.value) {
    const entry = currentEntries.get(key)
    if (
      !entry ||
      (refreshIcons && iconDomain(entry) === domain && (!data || decodedIcons.get(key) !== data))
    ) {
      icons.value.delete(key)
      decodedIcons.delete(key)
      resolvedIconGenerations.delete(key)
    }
  }
  void nextTick(observeIcons)
}
function updateSnapshot(data: StartupSnapshot, refreshIcons = false): void {
  snapshot.value = data
  updateIconCache('startup', refreshIcons)
}
async function refreshStartup(): Promise<void> {
  if (startupLoading.value || changing.value) return
  startupLoading.value = true
  startupLoadError.value = ''
  try {
    if (!window.api?.startup) throw new Error('请在桌面应用中打开启动项管理。')
    const result = await window.api.startup.scan()
    if (!result.ok) throw new Error(result.error)
    updateSnapshot(result.data, true)
  } catch (reason) {
    startupLoadError.value = errorMessage(reason, '读取启动项失败，请重试。')
  } finally {
    startupLoading.value = false
  }
}
async function refreshServices(): Promise<void> {
  if (servicesLoading.value) return
  servicesLoading.value = true
  servicesLoadError.value = ''
  try {
    if (!window.api?.startup) throw new Error('请在桌面应用中打开启动项管理。')
    const result = await window.api.startup.services()
    if (!result.ok) throw new Error(result.error)
    servicesSnapshot.value = result.data
    updateIconCache('service', true)
  } catch (reason) {
    servicesLoadError.value = errorMessage(reason, '读取服务项失败，请重试。')
  } finally {
    servicesLoading.value = false
  }
}
function refresh(): void {
  actionError.value = ''
  feedback.value = ''
  closeMenu(false)
  if (category.value === 'service') void refreshServices()
  else void refreshStartup()
}
async function openEntry(
  entry: ToolEntry,
  mode: 'details' | 'confirm',
  trigger: HTMLElement | null
): Promise<void> {
  if (loading.value || changing.value || dialog.value?.open) return
  if (mode === 'confirm' && (entry.source === 'service' || !entry.canToggle)) return
  closeMenu(false)
  actionTrigger = trigger
  selected.value = entry
  requestIcon(entry)
  dialogMode.value = mode
  dialogError.value = ''
  await nextTick()
  dialog.value?.showModal()
  dismissButton.value?.focus()
}
function showEntry(entry: ToolEntry, mode: 'details' | 'confirm', event: MouseEvent): void {
  void openEntry(entry, mode, event.currentTarget as HTMLElement)
}
function closeDialog(): void {
  if (changing.value || revealing.value || copying.value) return
  dialog.value?.close()
  selected.value = null
  if (actionTrigger?.isConnected && !actionTrigger.matches(':disabled')) actionTrigger.focus()
  else searchInput.value?.focus()
  actionTrigger = null
}
function closeAndRefresh(): void {
  closeDialog()
  refresh()
}
async function changeStatus(): Promise<void> {
  const entry = selected.value
  if (
    !entry ||
    entry.source === 'service' ||
    !entry.canToggle ||
    entry.status === 'unknown' ||
    changing.value
  )
    return
  changing.value = true
  dialogError.value = ''
  feedback.value = ''
  const enable = entry.status === 'disabled'
  try {
    const result = await window.api.startup.setEnabled(entry.id, enable)
    if (!result.ok) throw new Error(result.error)
    updateSnapshot(result.data)
    const current = result.data.entries.find((item) => item.id === entry.id)
    feedback.value =
      current?.status === (enable ? 'enabled' : 'disabled')
        ? '已' + (enable ? '恢复' : '禁用') + '：' + primaryName(entry)
        : '已提交修改，但未能确认预期状态。请刷新后查看。'
    changing.value = false
    await nextTick()
    closeDialog()
  } catch (reason) {
    dialogError.value = errorMessage(reason, '操作失败，请刷新列表后重试。')
  } finally {
    changing.value = false
  }
}
function canReveal(entry: ToolEntry): boolean {
  return Boolean(entry.targetPath || entry.source === 'folder')
}
async function entryAction(
  entry: ToolEntry,
  action: EntryAction,
  fromDialog = false
): Promise<void> {
  if (revealing.value || copying.value) return
  const actionCategory = category.value
  closeMenu(true)
  if (fromDialog) dialogError.value = ''
  else actionError.value = ''
  if (action === 'reveal') revealing.value = true
  else copying.value = true
  try {
    const result =
      action === 'reveal'
        ? await window.api.startup.reveal(entry.id)
        : await window.api.startup.copy(entry.id, action)
    if (!result.ok) throw new Error(result.error)
    if (action !== 'reveal' && category.value === actionCategory)
      feedback.value = action === 'command' ? '已复制启动命令' : '已复制配置位置'
  } catch (reason) {
    const message = errorMessage(
      reason,
      action === 'reveal' ? '无法打开所在目录。' : '复制失败，请重试。'
    )
    if (fromDialog) dialogError.value = message
    else if (category.value === actionCategory) actionError.value = message
  } finally {
    revealing.value = false
    copying.value = false
  }
}
async function toggleMenu(entry: ToolEntry, event: MouseEvent): Promise<void> {
  if (menuEntry.value?.id === entry.id) {
    closeMenu(true)
    return
  }
  menuTrigger = event.currentTarget as HTMLElement
  const bounds = menuTrigger.getBoundingClientRect()
  menuPosition.value = {
    left: Math.max(8, Math.min(bounds.right - 192, window.innerWidth - 200)) + 'px',
    top:
      (bounds.bottom + 160 > window.innerHeight
        ? Math.max(8, bounds.top - 156)
        : bounds.bottom + 5) + 'px'
  }
  menuEntry.value = entry
  await nextTick()
  menu.value?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus()
}
function closeMenu(restoreFocus = false): void {
  if (!menuEntry.value) return
  menuEntry.value = null
  if (restoreFocus && menuTrigger?.isConnected) menuTrigger.focus()
  menuTrigger = null
}
function menuDetails(): void {
  const entry = menuEntry.value
  const trigger = menuTrigger
  if (entry) void openEntry(entry, 'details', trigger)
}
function onMenuKey(event: KeyboardEvent): void {
  if (event.key === 'Escape' || event.key === 'Tab') {
    if (event.key === 'Escape') event.preventDefault()
    closeMenu(true)
    return
  }
  const buttons = Array.from(
    menu.value?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []
  )
  if (!buttons.length) return
  let index = buttons.indexOf(document.activeElement as HTMLButtonElement)
  if (event.key === 'ArrowDown') index = (index + 1) % buttons.length
  else if (event.key === 'ArrowUp') index = (index - 1 + buttons.length) % buttons.length
  else if (event.key === 'Home') index = 0
  else if (event.key === 'End') index = buttons.length - 1
  else return
  event.preventDefault()
  buttons[index]?.focus()
}
function outsideMenu(event: PointerEvent): void {
  const target = event.target as Node | null
  if (target && !menu.value?.contains(target) && !menuTrigger?.contains(target)) closeMenu(false)
}
function closeMenuOnResize(): void {
  closeMenu(false)
}
function resume(): void {
  iconsActive = true
  document.addEventListener('pointerdown', outsideMenu)
  window.addEventListener('resize', closeMenuOnResize)
  void nextTick(observeIcons)
}
function suspend(): void {
  iconsActive = false
  iconObserver?.disconnect()
  pendingIcons.clear()
  closeMenu(false)
  document.removeEventListener('pointerdown', outsideMenu)
  window.removeEventListener('resize', closeMenuOnResize)
}
watch([filtered, listPane], observeIcons, { flush: 'post' })
watch(
  () => [
    category.value,
    activeFilters.value.query,
    activeFilters.value.source,
    activeFilters.value.scope,
    activeFilters.value.status,
    activeFilters.value.startType,
    activeFilters.value.sortBy,
    activeFilters.value.ascending
  ],
  () => {
    closeMenu(false)
    listPane.value?.scrollTo({ top: 0 })
  }
)
watch(category, () => {
  actionError.value = ''
  feedback.value = ''
})
onMounted(() => {
  resume()
  void refreshStartup()
  void refreshServices()
})
onActivated(resume)
onDeactivated(suspend)
onBeforeUnmount(() => {
  disposed = true
  suspend()
  iconObserver = null
})
</script>

<template>
  <main class="startup-tool main-content">
    <div class="page-header">
      <div class="page-heading">
        <span class="tool-icon"><AppIcon name="startup" :size="23" /></span>
        <div>
          <h1>启动项管理</h1>
          <p class="page-description">查看开机启动配置与系统服务</p>
        </div>
      </div>
      <div class="page-actions">
        <button
          class="button secondary"
          type="button"
          :disabled="loading || changing"
          @click="refresh"
        >
          <AppIcon name="refresh" :size="15" />{{ loading ? '刷新中…' : '刷新' }}
        </button>
      </div>
    </div>

    <div v-if="loadError" class="notice startup-error" role="alert">
      <AppIcon name="alert" :size="16" />
      <span>{{ loadError }}{{ hasSnapshot ? ' 当前显示上次扫描的结果。' : '' }}</span>
      <button class="text-button" type="button" :disabled="loading" @click="refresh">重试</button>
    </div>
    <div v-if="actionError" class="notice startup-error" role="alert">
      <AppIcon name="alert" :size="16" /><span>{{ actionError }}</span>
      <button class="text-button" type="button" @click="actionError = ''">关闭</button>
    </div>
    <details v-if="warnings.length" class="notice startup-warnings">
      <summary>
        <AppIcon name="alert" :size="16" />部分来源未能完整读取（{{ warnings.length }}）
      </summary>
      <ul>
        <li v-for="(warning, index) in warnings" :key="index">{{ warning }}</li>
      </ul>
    </details>

    <section class="connections-panel" aria-label="启动项" :aria-busy="loading || changing">
      <div class="startup-tabs" role="tablist" aria-label="启动类别">
        <button
          v-for="(tab, index) in categories"
          :id="'startup-tab-' + tab.value"
          :key="tab.value"
          class="startup-tab"
          type="button"
          role="tab"
          :data-category="tab.value"
          :aria-selected="category === tab.value"
          aria-controls="startup-entries"
          :tabindex="category === tab.value ? 0 : -1"
          :disabled="changing"
          @click="category = tab.value"
          @keydown="onTabKey($event, index)"
        >
          {{ tab.label }}<span class="startup-tab-count">{{ tab.count ?? '—' }}</span>
        </button>
      </div>
      <div class="toolbar startup-toolbar">
        <div class="search-field">
          <AppIcon name="search" :size="16" />
          <input
            ref="searchInput"
            v-model="activeFilters.query"
            class="startup-search"
            type="search"
            :aria-label="'搜索' + categoryLabels[category]"
            :placeholder="
              category === 'service' ? '搜索名称、服务名或命令' : '搜索名称、命令或位置'
            "
          />
          <button
            v-if="activeFilters.query"
            class="icon-button"
            type="button"
            aria-label="清空搜索"
            @click="activeFilters.query = ''"
          >
            <AppIcon name="close" :size="14" />
          </button>
        </div>
        <div class="filters">
          <label v-if="category === 'startup'" class="select-field">
            <select v-model="activeFilters.source" aria-label="筛选来源">
              <option value="">全部来源</option>
              <option value="run">{{ sourceLabels.run }}</option>
              <option value="folder">{{ sourceLabels.folder }}</option>
              <option value="runOnce">{{ sourceLabels.runOnce }}</option>
            </select>
            <AppIcon name="down" :size="12" />
          </label>
          <label v-if="category !== 'service'" class="select-field">
            <select v-model="activeFilters.scope" aria-label="筛选范围">
              <option value="">全部范围</option>
              <option v-for="(label, value) in scopeLabels" :key="value" :value="value">
                {{ label }}
              </option>
            </select>
            <AppIcon name="down" :size="12" />
          </label>
          <label v-else class="select-field">
            <select v-model="activeFilters.startType" aria-label="筛选启动类型">
              <option value="automaticAll">自动（含延迟）</option>
              <option value="">全部启动类型</option>
              <option v-for="(label, value) in startTypeLabels" :key="value" :value="value">
                {{ label }}
              </option>
            </select>
            <AppIcon name="down" :size="12" />
          </label>
          <label class="select-field">
            <select v-model="activeFilters.status" aria-label="筛选状态">
              <option value="">{{ category === 'service' ? '全部运行状态' : '全部状态' }}</option>
              <template v-if="category === 'service'">
                <option v-for="(label, value) in serviceStateLabels" :key="value" :value="value">
                  {{ label }}
                </option>
              </template>
              <template v-else>
                <option v-for="(label, value) in statusLabels" :key="value" :value="value">
                  {{ label }}
                </option>
              </template>
            </select>
            <AppIcon name="down" :size="12" />
          </label>
        </div>
      </div>

      <div
        id="startup-entries"
        ref="listPane"
        class="table-container"
        role="tabpanel"
        :aria-labelledby="'startup-tab-' + category"
        @scroll.passive="closeMenu(false)"
      >
        <table class="startup-table" :data-category="category" aria-label="启动项列表">
          <colgroup>
            <col class="name-column" />
            <template v-if="category === 'service'">
              <col class="start-type-column" />
              <col class="service-state-column" />
            </template>
            <template v-else>
              <col :class="category === 'task' ? 'trigger-column' : 'source-column'" />
              <col class="scope-column" />
              <col class="status-column" />
            </template>
            <col :class="category === 'service' ? 'more-column' : 'action-column'" />
          </colgroup>
          <thead>
            <tr>
              <th scope="col" :aria-sort="sortState('name')">
                <button
                  class="sort-button startup-sort-name"
                  type="button"
                  @click="setSort('name')"
                >
                  名称<AppIcon :name="sortIcon('name')" :size="12" />
                </button>
              </th>
              <template v-if="category === 'service'">
                <th scope="col" :aria-sort="sortState('startType')">
                  <button
                    class="sort-button startup-sort-start-type"
                    type="button"
                    @click="setSort('startType')"
                  >
                    启动类型<AppIcon :name="sortIcon('startType')" :size="12" />
                  </button>
                </th>
                <th scope="col" :aria-sort="sortState('status')">
                  <button
                    class="sort-button startup-sort-status"
                    type="button"
                    @click="setSort('status')"
                  >
                    运行状态<AppIcon :name="sortIcon('status')" :size="12" />
                  </button>
                </th>
              </template>
              <template v-else>
                <th scope="col">{{ category === 'task' ? '触发条件' : '来源' }}</th>
                <th scope="col">范围</th>
                <th scope="col" :aria-sort="sortState('status')">
                  <button
                    class="sort-button startup-sort-status"
                    type="button"
                    @click="setSort('status')"
                  >
                    状态<AppIcon :name="sortIcon('status')" :size="12" />
                  </button>
                </th>
              </template>
              <th scope="col" class="actions-heading">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="entry in filtered"
              :key="entry.id"
              :data-entry-name="entry.name"
              :data-entry-source="entry.source"
              :data-start-type="entry.source === 'service' ? entry.startType : undefined"
              :data-service-state="entry.source === 'service' ? entry.state : undefined"
            >
              <td>
                <div class="entry-identity">
                  <span class="entry-icon" :data-entry-id="entry.id" aria-hidden="true">
                    <img
                      v-if="iconFor(entry)"
                      class="entry-icon-image"
                      :src="iconFor(entry)!"
                      alt=""
                      :draggable="false"
                      @load="iconDecoded(entry, $event)"
                      @error="iconFailed(entry, $event)"
                    />
                    <AppIcon v-else name="application" class="entry-icon-fallback" :size="24" />
                  </span>
                  <div class="entry-text">
                    <button
                      class="text-button entry-name"
                      type="button"
                      :title="primaryName(entry)"
                      :disabled="loading || changing"
                      @click="showEntry(entry, 'details', $event)"
                    >
                      {{ primaryName(entry) }}
                    </button>
                    <span
                      v-if="secondaryText(entry)"
                      class="entry-subtitle"
                      :title="secondaryText(entry) ?? undefined"
                      >{{ secondaryText(entry) }}</span
                    >
                  </div>
                </div>
              </td>
              <template v-if="entry.source === 'service'">
                <td class="service-start-type">{{ startTypeLabels[entry.startType] }}</td>
                <td>
                  <span class="status-pill service-state" :data-status="entry.state">{{
                    serviceStateLabels[entry.state]
                  }}</span>
                </td>
              </template>
              <template v-else>
                <td
                  v-if="category === 'task'"
                  class="entry-trigger"
                  :title="entry.trigger ?? undefined"
                >
                  {{ entry.trigger || '未提供' }}
                </td>
                <td v-else>{{ sourceLabels[entry.source] }}</td>
                <td>{{ scopeLabels[entry.scope] }}</td>
                <td>
                  <span class="status-pill" :data-status="entry.status">{{
                    statusLabels[entry.status]
                  }}</span>
                </td>
              </template>
              <td>
                <div class="entry-actions">
                  <template v-if="entry.source !== 'service'">
                    <button
                      v-if="entry.canToggle && entry.status !== 'unknown'"
                      class="button secondary startup-action"
                      type="button"
                      :disabled="loading || changing"
                      @click="showEntry(entry, 'confirm', $event)"
                    >
                      {{ entry.status === 'disabled' ? '恢复' : '禁用' }}
                    </button>
                    <span v-else class="read-only" :title="entry.reason || '此启动项仅供查看'"
                      >只读</span
                    >
                  </template>
                  <button
                    class="icon-button startup-more"
                    type="button"
                    :aria-label="primaryName(entry) + '的更多操作'"
                    aria-haspopup="menu"
                    aria-controls="startup-entry-menu"
                    :aria-expanded="menuEntry?.id === entry.id"
                    :disabled="loading || changing || revealing || copying"
                    @click.stop="toggleMenu(entry, $event)"
                  >
                    <span aria-hidden="true">⋯</span>
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="!filtered.length" class="empty-state">
          <div class="empty-icon">
            <AppIcon :name="loading ? 'refresh' : 'startup'" :size="26" />
          </div>
          <p v-if="loading">正在读取{{ categoryLabels[category] }}…</p>
          <p v-else-if="loadError && !hasSnapshot">暂时无法读取{{ categoryLabels[category] }}</p>
          <template v-else-if="hasFilters">
            <p>没有符合条件的{{ categoryLabels[category] }}</p>
            <button class="text-button" type="button" @click="clearFilters">清除筛选</button>
          </template>
          <p v-else>未发现{{ categoryLabels[category] }}</p>
        </div>
      </div>
      <div class="startup-footer">
        <span>显示 {{ filtered.length }} / {{ categoryEntries.length }} 项</span>
        <span v-if="feedback" class="startup-feedback" role="status">{{ feedback }}</span>
      </div>
    </section>

    <Teleport to="body">
      <div
        v-if="menuEntry"
        id="startup-entry-menu"
        ref="menu"
        class="startup-entry-menu"
        role="menu"
        :aria-label="primaryName(menuEntry) + '的操作'"
        :style="menuPosition"
        @keydown="onMenuKey"
      >
        <button
          role="menuitem"
          type="button"
          :disabled="!canReveal(menuEntry)"
          @click="entryAction(menuEntry, 'reveal')"
        >
          <AppIcon name="folder" :size="15" />打开所在目录
        </button>
        <button
          role="menuitem"
          type="button"
          :disabled="!menuEntry.command"
          @click="entryAction(menuEntry, 'command')"
        >
          <AppIcon name="copy" :size="15" />复制启动命令
        </button>
        <button
          role="menuitem"
          type="button"
          :disabled="!menuEntry.location"
          @click="entryAction(menuEntry, 'location')"
        >
          <AppIcon name="copy" :size="15" />复制配置位置
        </button>
        <button role="menuitem" type="button" @click="menuDetails">
          <AppIcon name="text" :size="15" />查看详情
        </button>
      </div>
    </Teleport>

    <dialog
      ref="dialog"
      class="confirm-dialog startup-dialog"
      aria-labelledby="startup-dialog-title"
      :aria-describedby="dialogMode === 'confirm' ? 'startup-dialog-description' : undefined"
      @cancel.prevent="closeDialog"
    >
      <template v-if="selected">
        <h2 id="startup-dialog-title">{{ dialogTitle }}</h2>
        <p
          v-if="dialogMode === 'confirm'"
          id="startup-dialog-description"
          class="dialog-description"
        >
          {{
            actionLabel === '恢复'
              ? '恢复后，该项目将按原配置自动运行。'
              : '禁用后，该项目不会按此配置自动启动，正在运行的程序不受影响。'
          }}
        </p>
        <dl class="startup-details">
          <dt>名称</dt>
          <dd class="entry-details-name">
            <span class="startup-details-icon" aria-hidden="true">
              <img
                v-if="iconFor(selected)"
                class="entry-icon-image"
                :src="iconFor(selected)!"
                alt=""
                :draggable="false"
                @load="iconDecoded(selected, $event)"
                @error="iconFailed(selected, $event)"
              />
              <AppIcon v-else name="application" class="entry-icon-fallback" :size="24" />
            </span>
            <span>{{ primaryName(selected) }}</span>
          </dd>
          <template v-if="selected.source === 'service'">
            <dt>服务名称</dt>
            <dd>{{ selected.name }}</dd>
            <dt>启动类型</dt>
            <dd>{{ startTypeLabels[selected.startType] }}</dd>
            <dt>运行状态</dt>
            <dd>{{ serviceStateLabels[selected.state] }}</dd>
          </template>
          <template v-else>
            <template v-if="primaryName(selected) !== selected.name"
              ><dt>原始名称</dt>
              <dd>{{ selected.name }}</dd></template
            >
            <dt>来源</dt>
            <dd>{{ sourceLabels[selected.source] }} · {{ scopeLabels[selected.scope] }}</dd>
            <dt>状态</dt>
            <dd>{{ statusLabels[selected.status] }}</dd>
            <template v-if="selected.trigger"
              ><dt>触发条件</dt>
              <dd>{{ selected.trigger }}</dd></template
            >
          </template>
          <template v-if="secondaryText(selected) && selected.description">
            <dt>说明</dt>
            <dd>{{ selected.description }}</dd>
          </template>
          <dt>命令</dt>
          <dd>{{ selected.command || '未提供' }}</dd>
          <dt>配置位置</dt>
          <dd>{{ selected.location }}</dd>
          <template v-if="selected.targetPath && selected.targetPath !== selected.command"
            ><dt>目标路径</dt>
            <dd>{{ selected.targetPath }}</dd></template
          >
        </dl>
        <p
          v-if="selected.source !== 'service' && selected.reason"
          class="dialog-description item-note"
        >
          {{ selected.reason }}
        </p>
        <p v-if="dialogError" class="dialog-error" role="alert">{{ dialogError }}</p>
        <div class="dialog-actions">
          <button
            v-if="dialogMode === 'details' && canReveal(selected)"
            class="button secondary"
            type="button"
            :disabled="revealing"
            @click="entryAction(selected, 'reveal', true)"
          >
            {{ revealing ? '正在打开…' : '打开所在目录' }}
          </button>
          <button
            v-if="dialogMode === 'confirm' && dialogError"
            class="button secondary"
            type="button"
            :disabled="changing"
            @click="closeAndRefresh"
          >
            关闭并刷新
          </button>
          <button
            ref="dismissButton"
            class="button secondary"
            type="button"
            :disabled="changing || revealing || copying"
            @click="closeDialog"
          >
            {{ dialogMode === 'confirm' ? '取消' : '关闭' }}
          </button>
          <button
            v-if="dialogMode === 'confirm'"
            class="button primary"
            type="button"
            :disabled="changing"
            @click="changeStatus"
          >
            {{ changing ? '处理中…' : '确认' + actionLabel }}
          </button>
        </div>
      </template>
    </dialog>
  </main>
</template>

<style scoped>
.startup-tool .page-header {
  flex-shrink: 0;
}
.page-description {
  margin: 5px 0 0;
  color: #74818a;
  font-size: 12px;
}
.startup-toolbar {
  flex-wrap: wrap;
  gap: 12px;
}
.startup-toolbar .search-field {
  flex: 1 1 220px;
  min-width: 180px;
  max-width: none;
}
.startup-toolbar .filters {
  flex-wrap: wrap;
  gap: 8px;
  margin-left: auto;
  max-width: 100%;
}
.startup-toolbar select {
  max-width: 170px;
}
.startup-tabs {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
  padding: 0 20px;
  overflow-x: auto;
  border-bottom: 1px solid var(--line);
}
.startup-tab {
  position: relative;
  height: 45px;
  gap: 8px;
  padding: 0 13px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: #75828c;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  transition:
    color 0.15s,
    background 0.15s;
}
.startup-tab:hover {
  color: var(--accent);
  background: #f8fafa;
}
.startup-tab[aria-selected='true'] {
  color: var(--accent);
}
.startup-tab[aria-selected='true']::after {
  content: '';
  position: absolute;
  left: 9px;
  right: 9px;
  bottom: -1px;
  height: 2px;
  border-radius: 2px 2px 0 0;
  background: var(--accent);
}
.startup-tab:focus-visible {
  outline-offset: -3px;
  border-radius: 4px;
}
.startup-tab-count {
  min-width: 18px;
  padding: 1px 5px;
  border-radius: 9px;
  background: #f1f4f6;
  color: #8f9ba4;
  font-size: 10px;
  font-weight: 500;
  line-height: 14px;
  font-variant-numeric: tabular-nums;
}
.startup-tab[aria-selected='true'] .startup-tab-count {
  background: var(--accent-soft);
  color: var(--accent);
}
.startup-table {
  min-width: 700px;
}
.startup-table[data-category='task'] {
  min-width: 760px;
}
.startup-table[data-category='service'] {
  min-width: 600px;
}
.name-column {
  width: auto;
}
.source-column {
  width: 127px;
}
.trigger-column {
  width: 170px;
}
.scope-column {
  width: 100px;
}
.status-column {
  width: 100px;
}
.action-column {
  width: 116px;
}
.start-type-column {
  width: 145px;
}
.service-state-column {
  width: 125px;
}
.more-column {
  width: 66px;
}
.startup-table td {
  height: 54px;
}
.entry-identity,
.entry-details-name {
  display: flex;
  align-items: center;
  gap: 11px;
  min-width: 0;
}
.entry-text {
  min-width: 0;
  flex: 1;
}
.entry-icon,
.startup-details-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  flex-shrink: 0;
  color: #8b99a4;
  pointer-events: none;
}
.entry-icon-image,
.entry-icon-fallback {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
}
.entry-details-name > span:last-child {
  min-width: 0;
  overflow-wrap: anywhere;
}
.entry-name {
  display: block;
  max-width: 100%;
  padding: 2px 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 600;
  font-size: 13px;
  text-align: left;
  color: #334a55;
}
.entry-name:hover {
  color: var(--accent);
}
.entry-subtitle {
  display: block;
  margin-top: 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  color: #8b969f;
  font-size: 11px;
}
.entry-trigger,
.service-start-type {
  color: #697b86;
  font-size: 12px;
}
.status-pill {
  display: inline-block;
  padding: 3px 7px;
  border-radius: 5px;
  background: #eef1f3;
  color: #687581;
  font-size: 11px;
}
.status-pill[data-status='enabled'],
.status-pill[data-status='running'] {
  background: #e8f4f1;
  color: #126c5a;
}
.status-pill[data-status='unknown'],
.status-pill[data-status='starting'],
.status-pill[data-status='stopping'],
.status-pill[data-status='pausing'],
.status-pill[data-status='resuming'] {
  background: #fcf3df;
  color: #82622d;
}
.entry-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
}
.startup-action {
  min-height: 27px;
  padding: 0 8px;
  font-size: 11px;
}
.read-only {
  color: #97a0a8;
  font-size: 11px;
}
.startup-more {
  flex-shrink: 0;
  width: 24px;
  height: 27px;
  color: #7f8d97;
}
.startup-more span {
  font-size: 23px;
  line-height: 1;
  transform: translateY(-3px);
}
.startup-more[aria-expanded='true'] {
  background: #edf5f3;
  color: var(--accent);
}
.actions-heading {
  text-align: right;
}
.startup-entry-menu {
  position: fixed;
  z-index: 100;
  width: 192px;
  padding: 5px;
  border: 1px solid #e1e7eb;
  border-radius: 8px;
  background: #fff;
  box-shadow: 0 8px 26px #23374220;
}
.startup-entry-menu button {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  min-height: 34px;
  padding: 0 10px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: #4c5f6b;
  text-align: left;
  font-size: 12px;
}
.startup-entry-menu button:hover,
.startup-entry-menu button:focus-visible {
  background: #eff7f5;
  color: var(--accent);
  outline-offset: -2px;
}
.startup-entry-menu button:disabled {
  color: #a9b1b7;
}
.startup-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 12px 20px;
  flex-shrink: 0;
  border-top: 1px solid var(--line);
  color: #65737e;
  font-size: 12px;
}
.startup-feedback {
  min-width: 0;
  color: #18705b;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.startup-error,
.startup-warnings {
  flex-shrink: 0;
}
.startup-warnings {
  display: block;
}
.startup-warnings summary {
  cursor: pointer;
}
.startup-warnings summary svg {
  vertical-align: middle;
  margin: 0 6px;
}
.startup-warnings ul {
  margin: 8px 0 0;
  max-height: 105px;
  overflow: auto;
  padding: 0 24px;
  overflow-wrap: anywhere;
}
.startup-dialog {
  width: 540px;
  max-height: calc(100% - 36px);
  overflow: auto;
}
.startup-details {
  display: grid;
  grid-template-columns: 72px minmax(0, 1fr);
  gap: 9px 12px;
  margin: 0;
  padding: 13px;
  border: 1px solid #e9edf0;
  border-radius: 8px;
  background: #f8fafb;
  user-select: text;
}
.startup-details dd {
  text-align: left;
  white-space: pre-wrap;
}
.item-note {
  margin: 12px 0 0;
}
@media (max-width: 1000px) {
  .startup-tabs {
    padding: 0 12px;
  }
  .startup-toolbar {
    padding: 14px 16px;
  }
  .startup-toolbar .search-field {
    flex-basis: 100%;
  }
  .startup-toolbar .filters {
    margin-left: 0;
  }
}
</style>
