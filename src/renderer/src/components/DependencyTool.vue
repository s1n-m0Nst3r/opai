<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import type {
  CopyConfiguration,
  CopyPreferences,
  CopyPreview,
  CopyProgress
} from '../../../shared/dependencies'
import AppIcon from './AppIcon.vue'

const defaults = ref<CopyPreferences>({
  configurations: [],
  defaultRepository: '',
  defaultNpm: '',
  defaultMaven: '',
  defaultMavenSettings: ''
})
const configurations = ref<CopyConfiguration[]>([])
const form = reactive<CopyConfiguration>({
  id: '',
  name: '',
  kind: 'frontend',
  projectDirectory: '',
  targetDirectory: '',
  repositoryDirectory: '',
  compilerExecutable: '',
  buildScript: 'build',
  mavenSettings: ''
})
const preview = ref<CopyPreview | null>(null)
const progress = ref<CopyProgress | null>(null)
const pending = ref(false)
const saving = ref(false)
const cancelling = ref(false)
const error = ref('')
const savedMessage = ref('')
let unsubscribe: (() => void) | undefined
let savedTimer: ReturnType<typeof setTimeout> | undefined
const busy = computed(
  () =>
    pending.value ||
    ['analyzing', 'copying', 'validating', 'committing'].includes(progress.value?.phase ?? '')
)
const phaseText = computed(
  () =>
    ({
      idle: '',
      analyzing: '正在检查目录',
      ready: '等待复制',
      copying: '正在复制依赖',
      validating: '正在验证离线构建',
      committing: '正在提交已验证的依赖',
      completed: '离线构建通过，复制完成',
      cancelled: '已取消，目标依赖未替换',
      failed: '未通过，目标依赖未替换'
    })[progress.value?.phase ?? 'idle']
)
const percent = computed(() =>
  progress.value?.phase === 'completed'
    ? 100
    : Math.min(
        99,
        Math.round(
          ((progress.value?.copiedBytes ?? 0) / Math.max(1, progress.value?.bytes ?? 0)) * 100
        )
      )
)
const showProgress = computed(
  () => progress.value && !['idle', 'ready'].includes(progress.value.phase)
)
const destination = computed(() =>
  form.targetDirectory
    ? form.targetDirectory.replace(/[\\/]+$/, '') +
      '\\' +
      (form.kind === 'frontend' ? 'node_modules' : 'repository')
    : ''
)

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' B'
  const units = ['KB', 'MB', 'GB', 'TB']
  let size = bytes / 1024
  let index = 0
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index++
  }
  return `${size.toFixed(size >= 10 ? 1 : 2)} ${units[index]}`
}
function resetForm(configuration?: CopyConfiguration): void {
  if (busy.value) return
  Object.assign(
    form,
    configuration ?? {
      id: '',
      name: '',
      kind: 'frontend',
      projectDirectory: '',
      targetDirectory: '',
      repositoryDirectory: defaults.value.defaultRepository,
      compilerExecutable: defaults.value.defaultNpm,
      buildScript: 'build',
      mavenSettings: defaults.value.defaultMavenSettings
    }
  )
  preview.value = null
  progress.value = null
  error.value = ''
  savedMessage.value = ''
}
function changeKind(kind: CopyConfiguration['kind']): void {
  if (busy.value || form.kind === kind) return
  form.kind = kind
  form.compilerExecutable =
    kind === 'frontend' ? defaults.value.defaultNpm : defaults.value.defaultMaven
}
watch(
  () => JSON.stringify(form),
  () => {
    preview.value = null
    if (!busy.value) progress.value = null
    error.value = ''
    savedMessage.value = ''
  }
)

async function browse(
  field:
    | 'projectDirectory'
    | 'targetDirectory'
    | 'repositoryDirectory'
    | 'compilerExecutable'
    | 'mavenSettings'
): Promise<void> {
  try {
    const result = await window.api.dependencies.browse(
      form[field],
      ['compilerExecutable', 'mavenSettings'].includes(field) ? 'file' : 'directory'
    )
    if (!result.ok) throw new Error(result.error)
    if (result.data) form[field] = result.data
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '无法选择目录。'
  }
}
function validate(): boolean {
  for (const [field, label] of [
    ['projectDirectory', '项目目录'],
    ['targetDirectory', '目标目录'],
    ['compilerExecutable', form.kind === 'frontend' ? 'npm 路径' : 'Maven 路径'],
    ...(form.kind === 'maven' ? [['repositoryDirectory', 'Maven 仓库']] : [])
  ]) {
    if (!(form[field as keyof CopyConfiguration] as string).trim()) {
      error.value = `请填写${label}。`
      return false
    }
  }
  if (form.kind === 'frontend' && !form.buildScript.trim()) {
    error.value = '请填写构建脚本。'
    return false
  }
  return true
}
async function persist(): Promise<boolean> {
  if (!validate()) return false
  const result = await window.api.dependencies.save({ ...form })
  if (!result.ok) throw new Error(result.error)
  configurations.value = result.data
  if (!form.id) {
    const latest = result.data[result.data.length - 1]
    if (latest) {
      form.id = latest.id
      form.name = latest.name
    }
  }
  return true
}
async function save(): Promise<void> {
  saving.value = true
  error.value = ''
  try {
    if (await persist()) {
      savedMessage.value = '已保存'
      clearTimeout(savedTimer)
      savedTimer = setTimeout(() => {
        savedMessage.value = ''
      }, 2500)
    }
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '配置保存失败。'
  } finally {
    saving.value = false
  }
}
async function remove(): Promise<void> {
  if (!form.id || busy.value) return
  try {
    const result = await window.api.dependencies.remove(form.id)
    if (!result.ok) throw new Error(result.error)
    configurations.value = result.data
    resetForm(result.data[0])
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '配置删除失败。'
  }
}
async function analyze(): Promise<void> {
  if (busy.value || !validate()) return
  pending.value = true
  error.value = ''
  cancelling.value = false
  preview.value = null
  try {
    if (!(await persist())) return
    const result = await window.api.dependencies.analyze({ ...form })
    if (!result.ok) throw new Error(result.error)
    preview.value = result.data
  } catch (reason) {
    if (progress.value?.phase !== 'cancelled')
      error.value = reason instanceof Error ? reason.message : '目录检查失败。'
  } finally {
    pending.value = false
    cancelling.value = false
  }
}
async function start(): Promise<void> {
  if (!preview.value || busy.value) return
  pending.value = true
  error.value = ''
  cancelling.value = false
  try {
    const result = await window.api.dependencies.start(preview.value.id)
    if (!result.ok) throw new Error(result.error)
    progress.value = result.data
  } catch (reason) {
    if (progress.value?.phase !== 'cancelled')
      error.value = reason instanceof Error ? reason.message : '复制失败。'
  } finally {
    pending.value = false
    cancelling.value = false
    preview.value = null
  }
}
async function cancel(): Promise<void> {
  cancelling.value = true
  try {
    const result = await window.api.dependencies.cancel()
    if (!result.ok) throw new Error(result.error)
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '取消失败。'
    cancelling.value = false
  }
}
async function openDirectory(path: string): Promise<void> {
  const result = await window.api.dependencies.openDirectory(path)
  if (!result.ok) error.value = result.error
}
onMounted(async () => {
  try {
    const result = await window.api.dependencies.load()
    if (!result.ok) throw new Error(result.error)
    defaults.value = result.data
    configurations.value = result.data.configurations
    resetForm(result.data.configurations[0])
    unsubscribe = window.api.dependencies.onProgress((value) => {
      progress.value = value
    })
    const current = await window.api.dependencies.state()
    if (current.ok && !['idle', 'ready'].includes(current.data.phase)) progress.value = current.data
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '无法读取配置。'
  }
})
onUnmounted(() => {
  unsubscribe?.()
  clearTimeout(savedTimer)
})
</script>

<template>
  <main class="main-content dependency-tool">
    <header class="page-header">
      <div class="page-heading">
        <div class="tool-icon"><AppIcon name="dependencies" :size="24" /></div>
        <h1>依赖复制</h1>
      </div>
      <div class="page-actions">
        <span v-if="savedMessage" class="saved-message" role="status"
          ><AppIcon name="check" :size="14" />{{ savedMessage }}</span
        ><button class="button secondary" :disabled="busy || saving" @click="save">
          {{ saving ? '保存中' : '保存配置' }}
        </button>
      </div>
    </header>
    <div v-if="error" class="notice copy-notice" role="alert">
      <AppIcon name="alert" :size="17" /><span>{{ error }}</span>
    </div>
    <div class="dependency-layout">
      <aside class="configuration-list" aria-label="项目配置">
        <div class="configuration-list-heading">
          <span>项目</span
          ><button
            class="icon-button"
            aria-label="新建配置"
            title="新建配置"
            :disabled="busy"
            @click="resetForm()"
          >
            <AppIcon name="plus" :size="17" />
          </button>
        </div>
        <div class="configuration-items">
          <button
            v-for="item in configurations"
            :key="item.id"
            class="configuration-item"
            :class="{ active: form.id === item.id }"
            :disabled="busy"
            @click="resetForm(item)"
          >
            <AppIcon :name="item.kind === 'frontend' ? 'folder' : 'copy'" :size="17" /><span
              ><strong>{{ item.name }}</strong
              ><small>{{
                item.kind === 'frontend' ? '前端 · node_modules' : 'Java · Maven'
              }}</small></span
            >
          </button>
          <div v-if="!configurations.length" class="configuration-empty">暂无保存的项目</div>
        </div>
        <button
          v-if="form.id"
          class="configuration-delete"
          :disabled="busy"
          title="仅删除配置，不删除文件"
          @click="remove"
        >
          <AppIcon name="trash" :size="14" />删除配置
        </button>
      </aside>
      <div class="dependency-content">
        <section class="copy-form-panel" aria-label="复制配置">
          <div class="copy-form-heading">
            <h2>{{ form.id ? form.name : '新建配置' }}</h2>
            <div class="segmented" role="group" aria-label="项目类型">
              <button
                :class="{ active: form.kind === 'frontend' }"
                :aria-pressed="form.kind === 'frontend'"
                :disabled="busy"
                @click="changeKind('frontend')"
              >
                前端</button
              ><button
                :class="{ active: form.kind === 'maven' }"
                :aria-pressed="form.kind === 'maven'"
                :disabled="busy"
                @click="changeKind('maven')"
              >
                Java / Maven
              </button>
            </div>
          </div>
          <fieldset :disabled="busy || saving" class="copy-fields">
            <div class="copy-field">
              <label for="copy-name">配置名称</label
              ><input
                id="copy-name"
                v-model="form.name"
                placeholder="使用项目目录名"
                maxlength="100"
              />
            </div>
            <div class="copy-field">
              <label for="copy-project">项目目录</label>
              <div class="path-input">
                <input
                  id="copy-project"
                  v-model="form.projectDirectory"
                  placeholder="选择包含 package.json 或 pom.xml 的项目根目录"
                  spellcheck="false"
                /><button
                  class="icon-button"
                  aria-label="选择项目目录"
                  @click="browse('projectDirectory')"
                >
                  <AppIcon name="folder" :size="17" />
                </button>
              </div>
            </div>
            <div v-if="form.kind === 'maven'" class="copy-field">
              <label for="copy-repository">Maven 仓库</label>
              <div class="path-input">
                <input
                  id="copy-repository"
                  v-model="form.repositoryDirectory"
                  placeholder="选择本地 repository 目录"
                  spellcheck="false"
                /><button
                  class="icon-button"
                  aria-label="选择 Maven 仓库"
                  @click="browse('repositoryDirectory')"
                >
                  <AppIcon name="folder" :size="17" />
                </button>
              </div>
              <p class="field-note">复制整个已缓存仓库，保留依赖、父 POM 和构建插件。</p>
            </div>
            <div class="copy-field">
              <label for="copy-target">目标目录</label>
              <div class="path-input">
                <input
                  id="copy-target"
                  v-model="form.targetDirectory"
                  placeholder="选择接收依赖的目录"
                  spellcheck="false"
                /><button
                  class="icon-button"
                  aria-label="选择目标目录"
                  @click="browse('targetDirectory')"
                >
                  <AppIcon name="folder" :size="17" />
                </button>
              </div>
              <p v-if="destination" class="field-note destination-note" :title="destination">
                {{ destination }}
              </p>
            </div>
            <div class="copy-field">
              <label for="copy-compiler">{{
                form.kind === 'frontend' ? 'npm 路径' : 'Maven 路径'
              }}</label>
              <div class="path-input">
                <input
                  id="copy-compiler"
                  v-model="form.compilerExecutable"
                  :placeholder="form.kind === 'frontend' ? '选择 npm.cmd' : '选择 mvn.cmd'"
                  spellcheck="false"
                /><button
                  class="icon-button"
                  aria-label="选择构建工具"
                  @click="browse('compilerExecutable')"
                >
                  <AppIcon name="folder" :size="17" />
                </button>
              </div>
            </div>
            <div v-if="form.kind === 'frontend'" class="copy-field">
              <label for="copy-script">构建脚本</label
              ><input
                id="copy-script"
                v-model="form.buildScript"
                placeholder="build"
                spellcheck="false"
              />
            </div>
            <div v-else class="copy-field">
              <label for="copy-settings">Maven 设置</label>
              <div class="path-input">
                <input
                  id="copy-settings"
                  v-model="form.mavenSettings"
                  placeholder="可选，使用 settings.xml 中的仓库和 profile 配置"
                  spellcheck="false"
                /><button
                  class="icon-button"
                  aria-label="选择 Maven 设置"
                  @click="browse('mavenSettings')"
                >
                  <AppIcon name="folder" :size="17" />
                </button>
              </div>
            </div>
          </fieldset>
          <div class="copy-form-actions">
            <span class="build-command">{{
              form.kind === 'frontend'
                ? `npm --offline run ${form.buildScript || 'build'}`
                : 'mvn -o install'
            }}</span
            ><button
              class="button"
              :class="preview ? 'secondary' : 'primary'"
              :disabled="busy || saving"
              @click="analyze"
            >
              <AppIcon name="search" :size="15" />{{
                progress?.phase === 'analyzing' ? '检查中' : '检查目录'
              }}
            </button>
          </div>
        </section>
        <section v-if="preview && !showProgress" class="copy-preview" aria-label="复制预览">
          <div class="copy-preview-heading">
            <h2>{{ form.kind === 'frontend' ? 'node_modules' : 'Maven 本地仓库' }}</h2>
            <span
              >{{ preview.files.toLocaleString() }} 个文件<span class="range-divider">·</span
              >{{ formatBytes(preview.bytes) }}</span
            >
          </div>
          <dl class="copy-paths">
            <div>
              <dt>来源</dt>
              <dd :title="preview.source">{{ preview.source }}</dd>
            </div>
            <div>
              <dt>目标</dt>
              <dd :title="preview.destination">{{ preview.destination }}</dd>
            </div>
          </dl>
          <div class="copy-preview-actions">
            <span>{{
              preview.replacesExisting
                ? '离线构建通过后替换，原目录保留备份。'
                : '复制后在临时项目副本中验证离线构建。'
            }}</span
            ><button class="button primary" :disabled="busy" @click="start">
              <AppIcon name="copy" :size="15" />复制并验证
            </button>
          </div>
        </section>
        <section
          v-if="showProgress"
          class="copy-progress-panel"
          :class="{ 'copy-complete': progress?.phase === 'completed' }"
          aria-label="复制进度"
          aria-live="polite"
        >
          <div class="copy-progress-heading">
            <h2>
              <AppIcon v-if="progress?.phase === 'completed'" name="check" :size="18" />{{
                phaseText
              }}
            </h2>
            <button
              v-if="busy && progress?.phase !== 'committing'"
              class="text-button"
              :disabled="cancelling"
              @click="cancel"
            >
              {{ cancelling ? '正在取消' : '取消' }}
            </button>
          </div>
          <progress
            v-if="busy || progress?.phase === 'completed'"
            :value="
              ['analyzing', 'validating'].includes(progress?.phase ?? '') ? undefined : percent
            "
            max="100"
            aria-label="复制进度"
          ></progress>
          <div v-if="progress" class="copy-progress-detail">
            <span
              >{{ progress.copiedFiles.toLocaleString() }} /
              {{ progress.files.toLocaleString() }} 个文件</span
            ><span
              >{{ formatBytes(progress.copiedBytes) }} / {{ formatBytes(progress.bytes) }}</span
            >
          </div>
          <p v-if="progress?.currentFile" class="current-file" :title="progress.currentFile">
            {{ progress.currentFile }}
          </p>
          <p v-if="progress?.phase === 'completed'" class="completed-destination">
            {{ progress.destination
            }}<button class="text-button" @click="openDirectory(progress.destination)">
              打开目录
            </button>
          </p>
          <p v-if="progress?.phase === 'completed'" class="result-command">
            {{ progress.command }}
          </p>
          <p v-if="progress?.phase === 'completed' && progress.links" class="field-note">
            若再次搬移 node_modules，先在新位置运行 node node_modules\.opai\restore-links.cjs
            重建目录链接。
          </p>
          <p v-if="progress?.backupDirectory" class="backup-location">
            原目录备份：<button
              class="text-button"
              @click="openDirectory(progress.backupDirectory!)"
            >
              {{ progress.backupDirectory }}
            </button>
          </p>
          <details v-if="progress?.log" class="build-output" :open="progress.phase === 'failed'">
            <summary>构建输出</summary>
            <pre>{{ progress.log }}</pre>
          </details>
        </section>
      </div>
    </div>
  </main>
</template>
