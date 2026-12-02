<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import type {
  StartupEntry,
  StartupScope,
  StartupSnapshot,
  StartupSource,
  StartupStatus
} from '../../../shared/startup'
import AppIcon from './AppIcon.vue'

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

const snapshot = ref<StartupSnapshot | null>(null)
const query = ref('')
const source = ref<StartupSource | ''>('')
const scope = ref<StartupScope | ''>('')
const status = ref<StartupStatus | ''>('')
const loading = ref(false)
const changing = ref(false)
const revealing = ref(false)
const loadError = ref('')
const dialogError = ref('')
const feedback = ref('')
const selected = ref<StartupEntry | null>(null)
const dialogMode = ref<'details' | 'confirm'>('details')
const dialog = ref<HTMLDialogElement>()
const dismissButton = ref<HTMLButtonElement>()
const searchInput = ref<HTMLInputElement>()
let actionTrigger: HTMLElement | null = null

const entries = computed(() => snapshot.value?.entries ?? [])
const warnings = computed(() => snapshot.value?.warnings ?? [])
const sourceTabs = computed(() => [
  { value: '' as StartupSource | '', label: '全部', count: entries.value.length },
  ...(Object.keys(sourceLabels) as StartupSource[]).map((value) => ({
    value,
    label: sourceLabels[value],
    count: entries.value.filter((entry) => entry.source === value).length
  }))
])
const filtered = computed(() => {
  const needle = query.value.trim().toLocaleLowerCase()
  return entries.value.filter((entry) => {
    if (source.value && entry.source !== source.value) return false
    if (scope.value && entry.scope !== scope.value) return false
    if (status.value && entry.status !== status.value) return false
    return (
      !needle ||
      [entry.name, entry.command, entry.location, entry.targetPath, entry.trigger].some((value) =>
        value?.toLocaleLowerCase().includes(needle)
      )
    )
  })
})
const hasFilters = computed(() =>
  Boolean(query.value.trim() || source.value || scope.value || status.value)
)
const actionLabel = computed(() => (selected.value?.status === 'disabled' ? '恢复' : '禁用'))
const dialogTitle = computed(() =>
  dialogMode.value === 'confirm' ? `${actionLabel.value}启动项` : '启动项详情'
)

function clearFilters(): void {
  query.value = ''
  source.value = ''
  scope.value = ''
  status.value = ''
}

function onTabKey(event: KeyboardEvent, index: number): void {
  const tabs = sourceTabs.value
  let next = index
  if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
  else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = tabs.length - 1
  else return
  event.preventDefault()
  source.value = tabs[next].value
  const buttons = (
    event.currentTarget as HTMLElement
  ).parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
  buttons?.[next]?.focus()
}

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback
}

async function refresh(): Promise<void> {
  if (loading.value || changing.value) return
  loading.value = true
  loadError.value = ''
  feedback.value = ''
  try {
    if (!window.api?.startup) throw new Error('请在桌面应用中打开启动项管理。')
    const result = await window.api.startup.scan()
    if (!result.ok) throw new Error(result.error)
    snapshot.value = result.data
  } catch (reason) {
    loadError.value = errorMessage(reason, '读取启动项失败，请重试。')
  } finally {
    loading.value = false
  }
}

async function showEntry(
  entry: StartupEntry,
  mode: 'details' | 'confirm',
  event: MouseEvent
): Promise<void> {
  if (loading.value || changing.value || dialog.value?.open) return
  actionTrigger = event.currentTarget as HTMLElement
  selected.value = entry
  dialogMode.value = mode
  dialogError.value = ''
  await nextTick()
  dialog.value?.showModal()
  dismissButton.value?.focus()
}

function closeDialog(): void {
  if (changing.value || revealing.value) return
  dialog.value?.close()
  selected.value = null
  if (actionTrigger?.isConnected && !actionTrigger.matches(':disabled')) actionTrigger.focus()
  else searchInput.value?.focus()
  actionTrigger = null
}

function closeAndRefresh(): void {
  closeDialog()
  void refresh()
}

async function changeStatus(): Promise<void> {
  const entry = selected.value
  if (!entry?.canToggle || entry.status === 'unknown' || changing.value) return
  changing.value = true
  dialogError.value = ''
  feedback.value = ''
  const enable = entry.status === 'disabled'
  try {
    const result = await window.api.startup.setEnabled(entry.id, enable)
    if (!result.ok) throw new Error(result.error)
    snapshot.value = result.data
    const current = result.data.entries.find((item) => item.id === entry.id)
    feedback.value =
      current?.status === (enable ? 'enabled' : 'disabled')
        ? `已${enable ? '恢复' : '禁用'}：${entry.name}`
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

async function revealTarget(): Promise<void> {
  if (!selected.value?.targetPath || revealing.value) return
  revealing.value = true
  dialogError.value = ''
  try {
    const result = await window.api.startup.reveal(selected.value.id)
    if (!result.ok) throw new Error(result.error)
  } catch (reason) {
    dialogError.value = errorMessage(reason, '无法打开文件位置。')
  } finally {
    revealing.value = false
  }
}

onMounted(() => void refresh())
</script>

<template>
  <main class="startup-tool main-content">
    <div class="page-header">
      <div class="page-heading">
        <span class="tool-icon"><AppIcon name="startup" :size="23" /></span>
        <div>
          <h1>启动项管理</h1>
          <p class="page-description">查看开机和登录时自动运行的项目</p>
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
      <span>{{ loadError }}{{ snapshot ? ' 当前显示上次扫描的结果。' : '' }}</span>
      <button class="text-button" type="button" :disabled="loading" @click="refresh">重试</button>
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
      <div class="startup-tabs" role="tablist" aria-label="按来源筛选">
        <button
          v-for="(tab, index) in sourceTabs"
          :id="`startup-tab-${tab.value || 'all'}`"
          :key="tab.value || 'all'"
          class="startup-tab"
          type="button"
          role="tab"
          :data-source="tab.value || 'all'"
          :aria-selected="source === tab.value"
          aria-controls="startup-entries"
          :tabindex="source === tab.value ? 0 : -1"
          @click="source = tab.value"
          @keydown="onTabKey($event, index)"
        >
          {{ tab.label }}
          <span v-if="snapshot" class="startup-tab-count">{{ tab.count }}</span>
        </button>
      </div>
      <div class="toolbar startup-toolbar">
        <div class="search-field">
          <AppIcon name="search" :size="16" />
          <input
            ref="searchInput"
            v-model="query"
            type="search"
            aria-label="搜索启动项"
            placeholder="搜索名称、命令或位置"
          />
          <button
            v-if="query"
            class="icon-button"
            type="button"
            aria-label="清空搜索"
            @click="query = ''"
          >
            <AppIcon name="close" :size="14" />
          </button>
        </div>
        <div class="filters">
          <label class="select-field">
            <select v-model="scope" aria-label="筛选范围">
              <option value="">全部范围</option>
              <option v-for="(label, value) in scopeLabels" :key="value" :value="value">
                {{ label }}
              </option>
            </select>
            <AppIcon name="down" :size="12" />
          </label>
          <label class="select-field">
            <select v-model="status" aria-label="筛选状态">
              <option value="">全部状态</option>
              <option v-for="(label, value) in statusLabels" :key="value" :value="value">
                {{ label }}
              </option>
            </select>
            <AppIcon name="down" :size="12" />
          </label>
        </div>
      </div>

      <div
        id="startup-entries"
        class="table-container"
        role="tabpanel"
        :aria-labelledby="`startup-tab-${source || 'all'}`"
      >
        <table class="startup-table" aria-label="启动项列表">
          <colgroup>
            <col class="name-column" />
            <col class="source-column" />
            <col class="scope-column" />
            <col class="status-column" />
            <col class="action-column" />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">名称</th>
              <th scope="col">来源</th>
              <th scope="col">范围</th>
              <th scope="col">状态</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="entry in filtered" :key="entry.id">
              <td>
                <button
                  class="text-button entry-name"
                  type="button"
                  :title="entry.name"
                  :disabled="loading || changing"
                  @click="showEntry(entry, 'details', $event)"
                >
                  {{ entry.name }}
                </button>
                <span
                  v-if="entry.trigger || entry.command"
                  class="entry-subtitle"
                  :title="entry.trigger || entry.command"
                  >{{ entry.trigger || entry.command }}</span
                >
              </td>
              <td>{{ sourceLabels[entry.source] }}</td>
              <td>{{ scopeLabels[entry.scope] }}</td>
              <td>
                <span class="status-pill" :data-status="entry.status">{{
                  statusLabels[entry.status]
                }}</span>
              </td>
              <td>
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
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="!filtered.length" class="empty-state">
          <div class="empty-icon">
            <AppIcon :name="loading ? 'refresh' : 'startup'" :size="26" />
          </div>
          <p v-if="loading">正在读取启动项…</p>
          <p v-else-if="loadError && !snapshot">暂时无法读取启动项</p>
          <template v-else-if="hasFilters">
            <p>没有符合条件的启动项</p>
            <button class="text-button" type="button" @click="clearFilters">清除筛选</button>
          </template>
          <p v-else>未发现启动项</p>
        </div>
      </div>
      <div class="startup-footer">
        <span>显示 {{ filtered.length }} / {{ entries.length }} 项</span>
        <span v-if="feedback" class="startup-feedback" role="status">{{ feedback }}</span>
      </div>
    </section>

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
          <dd>{{ selected.name }}</dd>
          <dt>来源</dt>
          <dd>{{ sourceLabels[selected.source] }} · {{ scopeLabels[selected.scope] }}</dd>
          <dt>状态</dt>
          <dd>{{ statusLabels[selected.status] }}</dd>
          <template v-if="selected.trigger"
            ><dt>触发条件</dt>
            <dd>{{ selected.trigger }}</dd></template
          >
          <dt>命令</dt>
          <dd>{{ selected.command || '未提供' }}</dd>
          <dt>配置位置</dt>
          <dd>{{ selected.location }}</dd>
          <template v-if="selected.targetPath && selected.targetPath !== selected.command">
            <dt>目标路径</dt>
            <dd>{{ selected.targetPath }}</dd>
          </template>
        </dl>
        <p v-if="selected.reason" class="dialog-description item-note">{{ selected.reason }}</p>
        <p v-if="dialogError" class="dialog-error" role="alert">{{ dialogError }}</p>
        <div class="dialog-actions">
          <button
            v-if="dialogMode === 'details' && selected.targetPath"
            class="button secondary"
            type="button"
            :disabled="revealing"
            @click="revealTarget"
          >
            {{ revealing ? '正在打开…' : '打开文件位置' }}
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
            :disabled="changing || revealing"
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
            {{ changing ? '处理中…' : `确认${actionLabel}` }}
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
.startup-tabs {
  display: flex;
  gap: 2px;
  flex-shrink: 0;
  padding: 0 20px;
  overflow-x: auto;
  border-bottom: 1px solid var(--line);
}
.startup-tab {
  position: relative;
  height: 45px;
  gap: 7px;
  padding: 0 12px;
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
  left: 8px;
  right: 8px;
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
.startup-toolbar .search-field {
  min-width: 190px;
}
.startup-toolbar .filters {
  flex-wrap: wrap;
  gap: 8px;
}
.startup-table {
  min-width: 600px;
}
.name-column {
  width: auto;
}
.source-column {
  width: 135px;
}
.scope-column,
.status-column {
  width: 102px;
}
.action-column {
  width: 92px;
}
.startup-table td {
  height: 53px;
}
.entry-name {
  display: block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 600;
  font-size: 13px;
  text-align: left;
}
.entry-subtitle {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  color: #73808a;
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
.status-pill[data-status='enabled'] {
  background: #e8f4f1;
  color: #126c5a;
}
.status-pill[data-status='unknown'] {
  background: #fcf3df;
  color: #82622d;
}
.startup-action {
  min-height: 28px;
  padding: 0 9px;
}
.read-only {
  color: #73808a;
  font-size: 12px;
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
    padding: 0 16px;
  }
}
</style>
