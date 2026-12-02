<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { PortConnection } from '../../../shared/ports'
import AppIcon from './AppIcon.vue'

const batchSize = 50
const loadAhead = 120
const connections = ref<PortConnection[]>([])
const query = ref('')
const protocol = ref('ALL')
const state = ref('ALL')
const loading = ref(false)
const error = ref('')
const warning = ref('')
const scannedAt = ref('')
const visibleLimit = ref(batchSize)
const sortBy = ref<'port' | 'pid'>('port')
const ascending = ref(true)
const selected = ref<PortConnection | null>(null)
const terminating = ref(false)
const terminateError = ref('')
const toast = ref('')
const confirmDialog = ref<HTMLDialogElement>()
const tableContainer = ref<HTMLDivElement>()
let tableResizeObserver: ResizeObserver | undefined
let toastTimeout: ReturnType<typeof setTimeout> | undefined
let actionTrigger: HTMLElement | null = null

const stateLabels: Record<string, string> = {
  LISTENING: '监听中',
  ESTABLISHED: '已连接',
  BOUND: '已绑定',
  TIME_WAIT: '等待回收',
  CLOSE_WAIT: '等待关闭',
  FIN_WAIT_1: '正在关闭',
  FIN_WAIT_2: '正在关闭',
  SYN_SENT: '连接中',
  SYN_RECEIVED: '接收连接',
  SYN_RECV: '接收连接',
  LAST_ACK: '等待确认',
  CLOSING: '正在关闭',
  CLOSED: '已关闭',
  DELETE_TCB: '正在删除'
}
const availableStates = computed(() => [...new Set(connections.value.map((item) => item.state))])
const filtered = computed(() => {
  const search = query.value.trim().toLowerCase()
  return connections.value
    .filter((item) => {
      if (protocol.value !== 'ALL' && !item.protocol.startsWith(protocol.value)) return false
      if (state.value !== 'ALL' && item.state !== state.value) return false
      return (
        !search ||
        [
          item.port,
          item.pid,
          item.processName,
          item.protocol,
          item.localAddress,
          item.remoteAddress ?? '',
          item.state,
          stateLabels[item.state] ?? ''
        ].some((value) => String(value).toLowerCase().includes(search))
      )
    })
    .sort((left, right) => {
      const difference = left[sortBy.value] - right[sortBy.value]
      return ascending.value ? difference : -difference
    })
})
const visibleConnections = computed(() => filtered.value.slice(0, visibleLimit.value))
const updateTime = computed(() =>
  scannedAt.value ? new Date(scannedAt.value).toLocaleTimeString('zh-CN', { hour12: false }) : ''
)
const hasFilters = computed(() => query.value || protocol.value !== 'ALL' || state.value !== 'ALL')
watch([query, protocol, state, sortBy, ascending], () => {
  visibleLimit.value = batchSize
  tableContainer.value?.scrollTo({ top: 0 })
})
watch(visibleConnections, loadMoreIfNeeded, { flush: 'post' })

function loadMoreIfNeeded(): void {
  const container = tableContainer.value
  if (!container?.clientHeight || visibleLimit.value >= filtered.value.length) return
  const remaining = container.scrollHeight - container.scrollTop - container.clientHeight
  if (remaining <= loadAhead) visibleLimit.value += batchSize
}

async function refresh(): Promise<void> {
  if (loading.value) return
  loading.value = true
  error.value = ''
  try {
    if (!window.api) throw new Error('请在桌面应用中打开端口工具。')
    const result = await window.api.scan()
    if (!result.ok) throw new Error(result.error)
    connections.value = result.data.connections
    scannedAt.value = result.data.scannedAt
    warning.value = result.data.warning ?? ''
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '读取失败，请重试。'
  } finally {
    loading.value = false
  }
}
function setSort(column: 'port' | 'pid'): void {
  if (sortBy.value === column) ascending.value = !ascending.value
  else {
    sortBy.value = column
    ascending.value = true
  }
}
function clearFilters(): void {
  query.value = ''
  protocol.value = 'ALL'
  state.value = 'ALL'
}
function stateClass(value: string): string {
  if (value === 'LISTENING') return 'listening'
  if (value === 'ESTABLISHED') return 'established'
  if (value === 'BOUND') return 'bound'
  return 'waiting'
}
async function openConfirm(connection: PortConnection, event: MouseEvent): Promise<void> {
  actionTrigger = event.currentTarget as HTMLElement
  selected.value = connection
  terminateError.value = ''
  await nextTick()
  confirmDialog.value?.showModal()
}
function closeConfirm(): void {
  if (terminating.value) return
  confirmDialog.value?.close()
  selected.value = null
  actionTrigger?.focus()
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
async function terminate(): Promise<void> {
  if (!selected.value || terminating.value) return
  terminating.value = true
  terminateError.value = ''
  const processName = selected.value.processName
  try {
    const result = await window.api.terminate(selected.value.id)
    if (!result.ok) throw new Error(result.error)
    terminating.value = false
    closeConfirm()
    toast.value = `已结束 ${processName}`
    clearTimeout(toastTimeout)
    toastTimeout = setTimeout(() => (toast.value = ''), 4000)
    await refresh()
  } catch (reason) {
    terminateError.value = reason instanceof Error ? reason.message : '操作失败，请重试。'
  } finally {
    terminating.value = false
  }
}
function handleShortcut(event: KeyboardEvent): void {
  if (event.key === 'F5' && !confirmDialog.value?.open) {
    event.preventDefault()
    void refresh()
  }
}
onMounted(() => {
  if (tableContainer.value) {
    tableResizeObserver = new ResizeObserver(loadMoreIfNeeded)
    tableResizeObserver.observe(tableContainer.value)
  }
  void refresh()
  window.addEventListener('keydown', handleShortcut)
})
onUnmounted(() => {
  tableResizeObserver?.disconnect()
  clearTimeout(toastTimeout)
  window.removeEventListener('keydown', handleShortcut)
})
</script>

<template>
  <div class="port-tool">
    <main class="main-content">
      <header class="page-header">
        <div class="page-heading">
          <div class="tool-icon"><AppIcon name="port" :size="26" /></div>
          <h1>端口占用</h1>
        </div>
        <div class="page-actions">
          <span v-if="updateTime" class="update-time" :title="scannedAt"
            >更新于 {{ updateTime }}</span
          >
          <button class="button primary" :disabled="loading || terminating" @click="refresh">
            <AppIcon name="refresh" :class="{ spinning: loading }" :size="16" />{{
              loading ? '扫描中' : '刷新'
            }}
          </button>
        </div>
      </header>
      <div v-if="error || warning" class="notice" role="alert">
        <AppIcon name="alert" :size="17" /><span
          >{{ error || warning }}{{ error && scannedAt ? ' 当前显示上次扫描结果。' : '' }}</span
        ><button v-if="error" class="text-button" :disabled="loading" @click="refresh">重试</button>
      </div>
      <section class="connections-panel" aria-label="端口连接">
        <div class="toolbar">
          <div class="search-field">
            <AppIcon name="search" :size="17" /><input
              v-model="query"
              type="search"
              aria-label="搜索连接"
              placeholder="搜索端口、进程、PID 或地址"
              autocomplete="off"
              spellcheck="false"
            /><button
              v-if="query"
              class="icon-button clear-search"
              aria-label="清空搜索"
              @click="query = ''"
            >
              <AppIcon name="close" :size="14" />
            </button>
          </div>
          <div class="filters">
            <div class="segmented" role="group" aria-label="协议">
              <button
                v-for="item in ['ALL', 'TCP', 'UDP']"
                :key="item"
                :aria-pressed="protocol === item"
                :class="{ active: protocol === item }"
                @click="protocol = item"
              >
                {{ item === 'ALL' ? '全部' : item }}
              </button>
            </div>
            <div class="select-field state-select">
              <select v-model="state" aria-label="连接状态">
                <option value="ALL">全部状态</option>
                <option v-for="item in availableStates" :key="item" :value="item">
                  {{ stateLabels[item] ?? item }}
                </option></select
              ><AppIcon name="down" :size="13" />
            </div>
          </div>
        </div>
        <div
          ref="tableContainer"
          class="table-container"
          role="region"
          aria-label="连接列表"
          :aria-busy="loading"
          tabindex="0"
          @scroll.passive="loadMoreIfNeeded"
        >
          <table>
            <colgroup>
              <col class="col-protocol" />
              <col class="col-port" />
              <col class="col-address" />
              <col class="col-remote" />
              <col class="col-state" />
              <col class="col-process" />
              <col class="col-pid" />
              <col class="col-action" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">协议</th>
                <th
                  scope="col"
                  :aria-sort="sortBy === 'port' ? (ascending ? 'ascending' : 'descending') : 'none'"
                >
                  <button class="sort-button" @click="setSort('port')">
                    端口<AppIcon
                      :name="sortBy === 'port' ? (ascending ? 'up' : 'down') : 'sort'"
                      :size="12"
                    />
                  </button>
                </th>
                <th scope="col">本地地址</th>
                <th scope="col">远程地址</th>
                <th scope="col">状态</th>
                <th scope="col">进程</th>
                <th
                  scope="col"
                  class="align-right"
                  :aria-sort="sortBy === 'pid' ? (ascending ? 'ascending' : 'descending') : 'none'"
                >
                  <button class="sort-button" @click="setSort('pid')">
                    PID<AppIcon
                      :name="sortBy === 'pid' ? (ascending ? 'up' : 'down') : 'sort'"
                      :size="12"
                    />
                  </button>
                </th>
                <th scope="col" class="align-center">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="connection in visibleConnections" :key="connection.id">
                <td>
                  <span
                    class="protocol-badge"
                    :class="{ udp: connection.protocol.startsWith('UDP') }"
                    >{{ connection.protocol }}</span
                  >
                </td>
                <td class="port-cell mono">{{ connection.port }}</td>
                <td class="address-cell mono" :title="connection.localAddress">
                  {{ connection.localAddress }}
                </td>
                <td class="address-cell mono" :title="connection.remoteAddress ?? ''">
                  <span :class="{ muted: !connection.remoteAddress }">{{
                    connection.remoteAddress ?? '—'
                  }}</span>
                </td>
                <td>
                  <span
                    class="state-badge"
                    :class="stateClass(connection.state)"
                    :title="connection.state"
                    ><span class="state-dot"></span
                    >{{ stateLabels[connection.state] ?? connection.state }}</span
                  >
                </td>
                <td class="process-cell" :title="connection.processName">
                  {{ connection.processName }}
                </td>
                <td class="pid-cell mono align-right">{{ connection.pid }}</td>
                <td class="align-center">
                  <button
                    class="icon-button terminate-button"
                    :disabled="!connection.canTerminate || loading || terminating"
                    :aria-label="`结束 ${connection.processName}（PID ${connection.pid}）`"
                    :title="
                      connection.canTerminate
                        ? `结束进程 ${connection.processName}`
                        : (connection.terminationBlockedReason ?? '无法结束该进程')
                    "
                    @click="openConfirm(connection, $event)"
                  >
                    <AppIcon name="power" :size="15" />
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="!visibleConnections.length" class="empty-state" role="status">
            <div class="empty-icon">
              <AppIcon
                :name="loading ? 'refresh' : 'port'"
                :size="28"
                :class="{ spinning: loading }"
              />
            </div>
            <p>
              {{
                loading
                  ? '正在读取端口'
                  : error && !scannedAt
                    ? '端口读取失败'
                    : hasFilters
                      ? '没有匹配的连接'
                      : '暂无连接'
              }}
            </p>
            <button v-if="hasFilters && !loading" class="text-button" @click="clearFilters">
              清除筛选
            </button>
          </div>
        </div>
        <footer class="port-list-summary" aria-live="polite">
          已显示 {{ visibleConnections.length }} / {{ filtered.length }} 条连接
        </footer>
      </section>
    </main>
    <Transition name="toast"
      ><div v-if="toast" class="toast-message" role="status">
        <AppIcon name="check" :size="17" />{{ toast }}
      </div></Transition
    >
    <dialog
      ref="confirmDialog"
      class="confirm-dialog"
      aria-labelledby="confirm-title"
      aria-describedby="confirm-description"
      @cancel.prevent="closeConfirm"
      @click="handleDialogClick"
    >
      <template v-if="selected">
        <div class="dialog-header">
          <div class="dialog-icon"><AppIcon name="power" :size="22" /></div>
          <button
            class="icon-button"
            aria-label="关闭"
            :disabled="terminating"
            @click="closeConfirm"
          >
            <AppIcon name="close" />
          </button>
        </div>
        <h2 id="confirm-title">结束进程？</h2>
        <p id="confirm-description" class="dialog-description">
          该进程的所有连接都会断开，未保存的数据可能丢失。
        </p>
        <dl class="process-details">
          <div>
            <dt>进程</dt>
            <dd>{{ selected.processName }}</dd>
          </div>
          <div>
            <dt>PID</dt>
            <dd class="mono">{{ selected.pid }}</dd>
          </div>
          <div>
            <dt>本地端口</dt>
            <dd class="mono">{{ selected.port }}</dd>
          </div>
        </dl>
        <p v-if="terminateError" class="dialog-error" role="alert">{{ terminateError }}</p>
        <div class="dialog-actions">
          <button class="button secondary" autofocus :disabled="terminating" @click="closeConfirm">
            取消</button
          ><button class="button danger" :disabled="terminating" @click="terminate">
            {{ terminating ? '正在结束' : '结束进程' }}
          </button>
        </div>
      </template>
    </dialog>
  </div>
</template>
