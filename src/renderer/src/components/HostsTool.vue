<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  addHostEntry,
  hostsMaxFileSize,
  listEntries,
  normalizeHostnames,
  parseHosts,
  removeHostEntry,
  serializeHosts,
  setHostEntryEnabled,
  updateHostEntry,
  validateHostsDraft
} from '../../../shared/hosts'
import type { HostsDocument, HostsEntry, HostsSnapshot } from '../../../shared/hosts'
import AppIcon from './AppIcon.vue'

type StatusFilter = 'all' | 'enabled' | 'disabled'

const filters: { value: StatusFilter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'enabled', label: '已启用' },
  { value: 'disabled', label: '已禁用' }
]

const snapshot = ref<HostsSnapshot | null>(null)
const doc = ref<HostsDocument>({ lines: [], eol: '\r\n', trailingNewline: true })
const baseline = ref('')
const query = ref('')
const statusFilter = ref<StatusFilter>('all')
const loading = ref(false)
const saving = ref(false)
const elevating = ref(false)
const loadError = ref('')
const saveError = ref('')
const conflict = ref(false)
const permissionIssue = ref(false)
const toast = ref('')

const entryDialog = ref<HTMLDialogElement>()
const deleteDialog = ref<HTMLDialogElement>()
const reloadDialog = ref<HTMLDialogElement>()
const rawDialog = ref<HTMLDialogElement>()
const addressInput = ref<HTMLInputElement>()
const deleteCancel = ref<HTMLButtonElement>()
const reloadCancel = ref<HTMLButtonElement>()
const rawEditor = ref<HTMLTextAreaElement>()
const searchInput = ref<HTMLInputElement>()

const editingIndex = ref<number | null>(null)
const form = ref({ address: '', hostnames: '', comment: '', enabled: true })
const formError = ref('')
const deleting = ref<HostsEntry | null>(null)
const rawText = ref('')
const rawError = ref('')

let toastTimeout: ReturnType<typeof setTimeout> | undefined
let actionTrigger: HTMLElement | null = null

const text = computed(() => serializeHosts(doc.value))
const dirty = computed(() => text.value !== baseline.value)
const entries = computed(() => listEntries(doc.value))
const enabledCount = computed(() => entries.value.filter((entry) => entry.enabled).length)
const filtered = computed(() => {
  const needle = query.value.trim().toLocaleLowerCase()
  return entries.value.filter((entry) => {
    if (statusFilter.value === 'enabled' && !entry.enabled) return false
    if (statusFilter.value === 'disabled' && entry.enabled) return false
    if (!needle) return true
    return [entry.address, ...entry.hostnames, entry.comment].some((value) =>
      value.toLocaleLowerCase().includes(needle)
    )
  })
})
const hasFilters = computed(() => Boolean(query.value.trim()) || statusFilter.value !== 'all')
const modifiedTime = computed(() => {
  const value = snapshot.value?.modifiedAt
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN', { hour12: false })
})
const showPermissionNotice = computed(
  () => Boolean(snapshot.value) && (permissionIssue.value || !snapshot.value?.writable)
)

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback
}

function clearFilters(): void {
  query.value = ''
  statusFilter.value = 'all'
}

function showToast(message: string): void {
  toast.value = message
  clearTimeout(toastTimeout)
  toastTimeout = setTimeout(() => (toast.value = ''), 4000)
}

function applySnapshot(data: HostsSnapshot): void {
  snapshot.value = data
  doc.value = parseHosts(data.content)
  baseline.value = serializeHosts(doc.value)
  permissionIssue.value = !data.writable
  conflict.value = false
  if (data.draft) {
    doc.value = parseHosts(data.draft.content)
    showToast('已恢复重启前的修改，点击保存写入 hosts 文件')
  }
}

async function load(): Promise<void> {
  if (loading.value || saving.value) return
  loading.value = true
  loadError.value = ''
  saveError.value = ''
  try {
    if (!window.api?.hosts) throw new Error('请在桌面应用中打开 Hosts 管理。')
    const result = await window.api.hosts.load()
    if (!result.ok) throw new Error(result.error)
    applySnapshot(result.data)
  } catch (reason) {
    loadError.value = errorMessage(reason, '读取 hosts 文件失败，请重试。')
  } finally {
    loading.value = false
  }
}

function refresh(): void {
  if (loading.value || saving.value) return
  if (dirty.value) {
    void openDialog(reloadDialog.value, reloadCancel.value)
    return
  }
  void load()
}

async function save(): Promise<void> {
  if (saving.value || loading.value || !dirty.value) return
  saving.value = true
  saveError.value = ''
  conflict.value = false
  try {
    const result = await window.api.hosts.save(text.value, snapshot.value?.digest ?? '')
    if (!result.ok) {
      saveError.value = result.error
      if (result.code === 'permission') permissionIssue.value = true
      if (result.code === 'conflict') conflict.value = true
      return
    }
    applySnapshot(result.data)
    showToast(result.data.lastBackup ? '已保存 hosts 文件，并创建了备份' : '已保存 hosts 文件')
  } catch (reason) {
    saveError.value = errorMessage(reason, '保存失败，请重试。')
  } finally {
    saving.value = false
  }
}

async function discardChanges(): Promise<void> {
  if (saving.value) return
  doc.value = parseHosts(baseline.value)
  saveError.value = ''
  conflict.value = false
  if (snapshot.value?.draft) {
    snapshot.value = { ...snapshot.value, draft: null }
    await window.api.hosts.clearDraft().catch(() => undefined)
  }
}

async function reveal(): Promise<void> {
  try {
    const result = await window.api.hosts.reveal()
    if (!result.ok) throw new Error(result.error)
  } catch (reason) {
    saveError.value = errorMessage(reason, '无法打开 hosts 文件位置。')
  }
}

async function elevate(): Promise<void> {
  if (elevating.value) return
  elevating.value = true
  saveError.value = ''
  try {
    const result = await window.api.hosts.elevate(
      dirty.value ? text.value : null,
      dirty.value ? (snapshot.value?.digest ?? '') : null
    )
    if (!result.ok) throw new Error(result.error)
    showToast('正在以管理员身份重启…')
    setTimeout(() => (elevating.value = false), 15000)
  } catch (reason) {
    saveError.value = errorMessage(reason, '无法以管理员身份重启。')
    elevating.value = false
  }
}

async function openDialog(
  dialog: HTMLDialogElement | undefined,
  focusTarget?: HTMLElement | null,
  event?: MouseEvent
): Promise<void> {
  if (!dialog || dialog.open) return
  actionTrigger = (event?.currentTarget as HTMLElement | null) ?? null
  await nextTick()
  dialog.showModal()
  focusTarget?.focus()
}

function closeDialog(dialog: HTMLDialogElement | undefined): void {
  dialog?.close()
  if (actionTrigger?.isConnected && !actionTrigger.matches(':disabled')) actionTrigger.focus()
  else searchInput.value?.focus()
  actionTrigger = null
}

function openAddDialog(): void {
  if (loading.value || !snapshot.value) return
  editingIndex.value = null
  form.value = { address: '127.0.0.1', hostnames: '', comment: '', enabled: true }
  formError.value = ''
  void openDialog(entryDialog.value, addressInput.value)
}

function openEditDialog(entry: HostsEntry, event: MouseEvent): void {
  editingIndex.value = entry.index
  form.value = {
    address: entry.address,
    hostnames: entry.hostnames.join(' '),
    comment: entry.comment,
    enabled: entry.enabled
  }
  formError.value = ''
  void openDialog(entryDialog.value, addressInput.value, event)
}

function closeEntryDialog(): void {
  closeDialog(entryDialog.value)
}

function submitEntry(): void {
  const address = form.value.address.trim()
  const hostnames = normalizeHostnames(form.value.hostnames)
  const comment = form.value.comment.replace(/\s+/g, ' ').trim()
  const error = validateHostsDraft({ address, hostnames, comment })
  if (error) {
    formError.value = error
    return
  }
  const draft = { address, hostnames, comment, enabled: form.value.enabled }
  const editing = editingIndex.value
  doc.value =
    editing === null ? addHostEntry(doc.value, draft) : updateHostEntry(doc.value, editing, draft)
  closeDialog(entryDialog.value)
}

function toggleEntry(entry: HostsEntry): void {
  if (loading.value || saving.value) return
  doc.value = setHostEntryEnabled(doc.value, entry.index, !entry.enabled)
}

async function askDelete(entry: HostsEntry, event: MouseEvent): Promise<void> {
  deleting.value = entry
  await openDialog(deleteDialog.value, deleteCancel.value, event)
}

function closeDeleteDialog(): void {
  deleting.value = null
  closeDialog(deleteDialog.value)
}

function confirmDelete(): void {
  const entry = deleting.value
  if (!entry) return
  doc.value = removeHostEntry(doc.value, entry.index)
  deleting.value = null
  deleteDialog.value?.close()
  searchInput.value?.focus()
}

function closeReloadDialog(): void {
  closeDialog(reloadDialog.value)
}

function reloadFromDisk(): void {
  reloadDialog.value?.close()
  actionTrigger = null
  void window.api.hosts
    .clearDraft()
    .catch(() => undefined)
    .then(() => load())
    .then(() => searchInput.value?.focus())
}

function openRawDialog(): void {
  if (loading.value || !snapshot.value) return
  rawText.value = text.value
  rawError.value = ''
  void openDialog(rawDialog.value, rawEditor.value)
}

function closeRawDialog(): void {
  closeDialog(rawDialog.value)
}

function applyRaw(): void {
  if (rawText.value.includes('\0')) {
    rawError.value = '内容不能包含空字符。'
    return
  }
  if (new TextEncoder().encode(rawText.value).length > hostsMaxFileSize) {
    rawError.value = '内容超过 1 MB，无法应用。'
    return
  }
  doc.value = parseHosts(rawText.value)
  closeDialog(rawDialog.value)
}

onMounted(() => void load())
watch(dirty, (value) => window.api?.hosts?.setDirty(value), { immediate: true })
onUnmounted(() => {
  clearTimeout(toastTimeout)
  window.api?.hosts?.setDirty(false)
})
</script>

<template>
  <main class="hosts-tool main-content">
    <div class="page-header">
      <div class="page-heading">
        <span class="tool-icon"><AppIcon name="hosts" :size="23" /></span>
        <div>
          <h1>Hosts 管理</h1>
          <p class="page-description">编辑 hosts 文件，管理本机域名映射</p>
        </div>
      </div>
      <div class="page-actions">
        <button
          class="button secondary"
          type="button"
          :disabled="loading || saving"
          @click="reveal"
        >
          <AppIcon name="folder" :size="15" />打开位置
        </button>
        <button
          class="button secondary"
          type="button"
          :disabled="loading || saving"
          @click="refresh"
        >
          <AppIcon name="refresh" :size="15" />{{ loading ? '加载中…' : '刷新' }}
        </button>
      </div>
    </div>

    <div v-if="loadError" class="notice hosts-notice" role="alert">
      <AppIcon name="alert" :size="16" />
      <span>{{ loadError }}{{ snapshot ? ' 当前显示上次读取的内容。' : '' }}</span>
      <button class="text-button" type="button" :disabled="loading" @click="load">重试</button>
    </div>
    <div v-if="showPermissionNotice" class="notice hosts-notice hosts-permission">
      <AppIcon name="shield" :size="16" />
      <span>当前没有修改 hosts 文件的权限，保存需要以管理员身份运行 opai。</span>
      <button
        v-if="snapshot?.canElevate"
        class="text-button"
        type="button"
        :disabled="elevating"
        @click="elevate"
      >
        {{ elevating ? '正在重启…' : '以管理员身份重启' }}
      </button>
    </div>
    <div v-if="saveError" class="notice hosts-notice hosts-save-error" role="alert">
      <AppIcon name="alert" :size="16" />
      <span>{{ saveError }}</span>
      <button v-if="conflict" class="text-button" type="button" @click="refresh">重新加载</button>
    </div>

    <section class="connections-panel" aria-label="hosts 映射" :aria-busy="loading || saving">
      <div class="toolbar hosts-toolbar">
        <div class="search-field">
          <AppIcon name="search" :size="16" />
          <input
            ref="searchInput"
            v-model="query"
            type="search"
            aria-label="搜索 hosts 映射"
            placeholder="搜索 IP、域名或备注"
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
          <div class="segmented" role="group" aria-label="筛选状态">
            <button
              v-for="option in filters"
              :key="option.value"
              type="button"
              :class="{ active: statusFilter === option.value }"
              :aria-pressed="statusFilter === option.value"
              @click="statusFilter = option.value"
            >
              {{ option.label }}
            </button>
          </div>
          <button
            class="button secondary"
            type="button"
            :disabled="loading || !snapshot"
            @click="openRawDialog"
          >
            <AppIcon name="text" :size="15" />原始文本
          </button>
          <button
            class="button primary"
            type="button"
            :disabled="loading || !snapshot"
            @click="openAddDialog"
          >
            <AppIcon name="plus" :size="15" />新增映射
          </button>
        </div>
      </div>

      <div class="table-container">
        <table class="hosts-table" aria-label="hosts 映射列表">
          <colgroup>
            <col class="switch-column" />
            <col class="address-column" />
            <col class="hostname-column" />
            <col class="comment-column" />
            <col class="actions-column" />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">启用</th>
              <th scope="col">IP 地址</th>
              <th scope="col">域名</th>
              <th scope="col">备注</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="entry in filtered" :key="entry.index" :class="{ disabled: !entry.enabled }">
              <td>
                <label class="switch">
                  <input
                    type="checkbox"
                    :checked="entry.enabled"
                    :aria-label="`${entry.enabled ? '禁用' : '启用'} ${entry.hostnames[0]}`"
                    :disabled="loading || saving"
                    @change="toggleEntry(entry)"
                  />
                  <span class="switch-track" aria-hidden="true"></span>
                </label>
              </td>
              <td class="mono address-cell">{{ entry.address }}</td>
              <td class="hostnames-cell">
                <span
                  v-for="hostname in entry.hostnames"
                  :key="hostname"
                  class="hostname"
                  :title="hostname"
                  >{{ hostname }}</span
                >
              </td>
              <td class="comment-cell" :title="entry.comment">{{ entry.comment || '—' }}</td>
              <td>
                <div class="row-actions">
                  <button
                    class="icon-button"
                    type="button"
                    :aria-label="`编辑映射 ${entry.hostnames[0]}`"
                    :disabled="loading || saving"
                    @click="openEditDialog(entry, $event)"
                  >
                    <AppIcon name="edit" :size="14" />
                  </button>
                  <button
                    class="icon-button delete-button"
                    type="button"
                    :aria-label="`删除映射 ${entry.hostnames[0]}`"
                    :disabled="loading || saving"
                    @click="askDelete(entry, $event)"
                  >
                    <AppIcon name="trash" :size="14" />
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="!filtered.length" class="empty-state">
          <div class="empty-icon">
            <AppIcon :name="loading ? 'refresh' : 'hosts'" :size="26" />
          </div>
          <p v-if="loading">正在读取 hosts 文件…</p>
          <p v-else-if="loadError && !snapshot">暂时无法读取 hosts 文件</p>
          <template v-else-if="hasFilters">
            <p>没有符合条件的映射</p>
            <button class="text-button" type="button" @click="clearFilters">清除筛选</button>
          </template>
          <template v-else>
            <p>hosts 文件中还没有映射</p>
            <button class="text-button" type="button" @click="openAddDialog">新增映射</button>
          </template>
        </div>
      </div>

      <div class="hosts-footer">
        <div class="hosts-meta">
          <span class="hosts-path mono" :title="snapshot?.path">{{ snapshot?.path ?? '' }}</span>
          <span v-if="modifiedTime" class="update-time">更新于 {{ modifiedTime }}</span>
        </div>
        <div class="hosts-actions">
          <span class="hosts-count">
            共 <strong>{{ entries.length }}</strong> 条 · 已启用
            <strong>{{ enabledCount }}</strong> 条
          </span>
          <span v-if="dirty" class="dirty-indicator"><span class="dirty-dot"></span>未保存</span>
          <button
            class="button secondary"
            type="button"
            :disabled="!dirty || saving"
            @click="discardChanges"
          >
            撤销
          </button>
          <button
            class="button primary"
            type="button"
            :disabled="!dirty || saving || loading"
            @click="save"
          >
            {{ saving ? '保存中…' : '保存' }}
          </button>
        </div>
      </div>
    </section>

    <dialog
      ref="entryDialog"
      class="confirm-dialog hosts-dialog"
      aria-labelledby="hosts-entry-title"
      @cancel.prevent="closeEntryDialog"
    >
      <h2 id="hosts-entry-title">{{ editingIndex === null ? '新增映射' : '编辑映射' }}</h2>
      <p class="dialog-description">
        多个域名可以用空格或逗号分隔。修改会先保留在页面中，点击“保存”后写入 hosts 文件。
      </p>
      <form class="hosts-form" novalidate @submit.prevent="submitEntry">
        <div class="hosts-field">
          <label for="hosts-address">IP 地址</label>
          <input
            id="hosts-address"
            ref="addressInput"
            v-model="form.address"
            type="text"
            inputmode="decimal"
            placeholder="127.0.0.1"
            autocomplete="off"
            spellcheck="false"
          />
        </div>
        <div class="hosts-field">
          <label for="hosts-hostnames">域名</label>
          <input
            id="hosts-hostnames"
            v-model="form.hostnames"
            type="text"
            placeholder="example.com www.example.com"
            autocomplete="off"
            spellcheck="false"
          />
        </div>
        <div class="hosts-field">
          <label for="hosts-comment">备注</label>
          <input
            id="hosts-comment"
            v-model="form.comment"
            type="text"
            placeholder="可选"
            autocomplete="off"
          />
        </div>
        <label class="hosts-toggle">
          <input v-model="form.enabled" type="checkbox" />启用此映射
        </label>
        <p v-if="formError" class="dialog-error" role="alert">{{ formError }}</p>
        <div class="dialog-actions">
          <button class="button secondary" type="button" @click="closeEntryDialog">取消</button>
          <button class="button primary" type="submit">
            {{ editingIndex === null ? '添加' : '保存' }}
          </button>
        </div>
      </form>
    </dialog>

    <dialog
      ref="deleteDialog"
      class="confirm-dialog hosts-dialog"
      aria-labelledby="hosts-delete-title"
      @cancel.prevent="closeDeleteDialog"
    >
      <h2 id="hosts-delete-title">删除映射</h2>
      <p class="dialog-description">保存后，这条映射将从 hosts 文件中移除。</p>
      <dl v-if="deleting" class="hosts-details">
        <dt>IP 地址</dt>
        <dd class="mono">{{ deleting.address }}</dd>
        <dt>域名</dt>
        <dd>{{ deleting.hostnames.join(' ') }}</dd>
        <template v-if="deleting.comment">
          <dt>备注</dt>
          <dd>{{ deleting.comment }}</dd>
        </template>
      </dl>
      <div class="dialog-actions">
        <button
          ref="deleteCancel"
          class="button secondary"
          type="button"
          @click="closeDeleteDialog"
        >
          取消
        </button>
        <button class="button danger" type="button" @click="confirmDelete">删除</button>
      </div>
    </dialog>

    <dialog
      ref="reloadDialog"
      class="confirm-dialog hosts-dialog"
      aria-labelledby="hosts-reload-title"
      @cancel.prevent="closeReloadDialog"
    >
      <h2 id="hosts-reload-title">放弃未保存的修改？</h2>
      <p class="dialog-description">
        重新加载会用磁盘上的 hosts 文件替换当前内容，未保存的修改将丢失。
      </p>
      <div class="dialog-actions">
        <button
          ref="reloadCancel"
          class="button secondary"
          type="button"
          @click="closeReloadDialog"
        >
          继续编辑
        </button>
        <button class="button primary" type="button" @click="reloadFromDisk">放弃并重新加载</button>
      </div>
    </dialog>

    <dialog
      ref="rawDialog"
      class="confirm-dialog hosts-raw-dialog"
      aria-labelledby="hosts-raw-title"
      @cancel.prevent="closeRawDialog"
    >
      <h2 id="hosts-raw-title">原始内容</h2>
      <p class="dialog-description">
        直接编辑 hosts 文件的全部文本，包括注释和空行。应用后仍需要点击“保存”才会写入文件。
      </p>
      <textarea
        ref="rawEditor"
        v-model="rawText"
        class="hosts-raw-text"
        wrap="off"
        spellcheck="false"
        aria-label="hosts 原始内容"
      ></textarea>
      <p v-if="rawError" class="dialog-error" role="alert">{{ rawError }}</p>
      <div class="dialog-actions">
        <button class="button secondary" type="button" @click="closeRawDialog">取消</button>
        <button class="button primary" type="button" @click="applyRaw">应用</button>
      </div>
    </dialog>

    <Transition name="toast"
      ><div v-if="toast" class="toast-message" role="status">
        <AppIcon name="check" :size="17" />{{ toast }}
      </div></Transition
    >
  </main>
</template>

<style scoped>
.hosts-tool .page-header {
  flex-shrink: 0;
}
.page-description {
  margin: 5px 0 0;
  color: #74818a;
  font-size: 12px;
}
.hosts-notice {
  flex-shrink: 0;
}
.hosts-permission {
  background: #fffbf0;
  color: #8f6f2b;
}
.hosts-toolbar {
  flex-wrap: wrap;
  gap: 12px;
}
.hosts-toolbar .search-field {
  min-width: 190px;
}
.hosts-toolbar .filters {
  flex-wrap: wrap;
  gap: 8px;
}
.hosts-toolbar .segmented button {
  min-width: 50px;
}
.hosts-table {
  min-width: 780px;
}
.switch-column {
  width: 74px;
}
.address-column {
  width: 172px;
}
.hostname-column {
  width: auto;
}
.comment-column {
  width: 230px;
}
.actions-column {
  width: 96px;
}
.hosts-table td {
  height: 52px;
}
.hosts-table tr.disabled .address-cell,
.hosts-table tr.disabled .hostname,
.hosts-table tr.disabled .comment-cell {
  color: #a4aeb6;
}
.switch {
  display: inline-flex;
  align-items: center;
  cursor: pointer;
}
.switch input {
  position: absolute;
  width: 0;
  height: 0;
  opacity: 0;
}
.switch-track {
  position: relative;
  display: inline-block;
  width: 31px;
  height: 17px;
  border-radius: 9px;
  background: #dde4e8;
  transition: background 0.15s;
}
.switch-track::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 13px;
  height: 13px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px #1b2c3b33;
  transition: transform 0.15s;
}
.switch input:checked + .switch-track {
  background: var(--accent);
}
.switch input:checked + .switch-track::after {
  transform: translateX(14px);
}
.switch input:focus-visible + .switch-track {
  outline: 2px solid #35a4a1;
  outline-offset: 2px;
}
.switch input:disabled + .switch-track {
  opacity: 0.55;
}
.address-cell {
  color: #3f505b;
}
.hostnames-cell {
  white-space: normal;
  line-height: 1.7;
  padding-top: 7px;
  padding-bottom: 7px;
}
.hostname {
  display: inline-block;
  margin: 2px 5px 2px 0;
  padding: 1px 6px;
  border-radius: 4px;
  background: #f1f5f6;
  color: #4a5b66;
  font-family: Consolas, 'SFMono-Regular', monospace;
  font-size: 11px;
}
.comment-cell {
  color: #7c8a94;
  font-size: 12px;
}
.row-actions {
  display: flex;
  gap: 4px;
}
.delete-button:hover {
  color: #bd5555;
  background: #fdf3f2;
}
.hosts-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-shrink: 0;
  min-height: 64px;
  padding: 12px 20px;
  border-top: 1px solid var(--line);
}
.hosts-meta {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.hosts-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #7b8a95;
  font-size: 11px;
}
.hosts-meta .update-time {
  font-size: 11px;
}
.hosts-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}
.hosts-count {
  color: #7d8a94;
  font-size: 12px;
  white-space: nowrap;
}
.hosts-count strong {
  color: #4e5f6a;
  font-weight: 600;
}
.dirty-indicator {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 7px;
  border-radius: 5px;
  background: #fcf3df;
  color: #82622d;
  font-size: 11px;
  white-space: nowrap;
}
.dirty-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
}
.hosts-dialog {
  width: 460px;
  max-height: calc(100% - 36px);
  overflow: auto;
}
.hosts-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.hosts-field {
  display: grid;
  grid-template-columns: 64px minmax(0, 1fr);
  align-items: center;
  gap: 12px;
}
.hosts-field label {
  color: #6a7a86;
  font-size: 12px;
}
.hosts-field input[type='text'] {
  width: 100%;
  height: 36px;
  border: 1px solid #e0e6ea;
  border-radius: 6px;
  padding: 0 10px;
  color: #43545f;
  font-size: 12px;
  background: #fff;
  outline: none;
}
.hosts-field input[type='text']::placeholder {
  color: #a4adb5;
  font-size: 11px;
}
.hosts-field input[type='text']:focus {
  border-color: #68b3af;
  box-shadow: 0 0 0 3px #087f800b;
}
.hosts-toggle {
  display: flex;
  align-items: center;
  gap: 8px;
  color: #5f6f7b;
  font-size: 12px;
  cursor: pointer;
}
.hosts-toggle input {
  width: 15px;
  height: 15px;
  accent-color: var(--accent);
}
.hosts-details {
  display: grid;
  grid-template-columns: 64px minmax(0, 1fr);
  gap: 9px 12px;
  margin: 0;
  padding: 13px;
  border: 1px solid #e9edf0;
  border-radius: 8px;
  background: #f8fafb;
  user-select: text;
}
.hosts-details dd {
  text-align: left;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.hosts-raw-dialog {
  width: 780px;
  max-width: calc(100% - 36px);
}
.hosts-raw-text {
  width: 100%;
  height: min(52vh, 440px);
  resize: vertical;
  border: 1px solid #e0e6ea;
  border-radius: 8px;
  padding: 12px 14px;
  font-family: Consolas, 'SFMono-Regular', monospace;
  font-size: 12px;
  line-height: 1.75;
  color: #3d4d58;
  background: #fff;
  outline: none;
}
.hosts-raw-text:focus {
  border-color: #68b3af;
  box-shadow: 0 0 0 3px #087f800b;
}
@media (max-width: 1000px) {
  .hosts-footer {
    flex-wrap: wrap;
    gap: 10px;
    padding: 12px 16px;
  }
  .hosts-actions {
    width: 100%;
    justify-content: flex-end;
  }
}
</style>
