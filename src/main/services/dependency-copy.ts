import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { CopyConfiguration, CopyPreview, CopyProgress } from '../../shared/dependencies'
import { buildDescription, launchOfflineBuild, prepareBuildWorkspace } from './offline-build'
import { writeLinkRestoration } from './link-restoration'

interface Entry {
  source: string
  relative: string
  kind: 'file' | 'directory' | 'link'
  size: number
  modified: number
  linkTarget?: string
}
interface Plan {
  preview: CopyPreview
  entries: Entry[]
  configuration: CopyConfiguration
}

class Cancelled extends Error {}

export const initialProgress = (): CopyProgress => ({
  phase: 'idle',
  configurationId: '',
  files: 0,
  copiedFiles: 0,
  bytes: 0,
  copiedBytes: 0,
  links: 0,
  currentFile: '',
  destination: '',
  backupDirectory: null,
  error: null,
  log: '',
  command: ''
})

export function validateConfiguration(value: unknown): CopyConfiguration {
  if (!value || typeof value !== 'object') throw new Error('无效的复制配置。')
  const configuration = value as Record<string, unknown>
  for (const field of [
    'id',
    'name',
    'projectDirectory',
    'targetDirectory',
    'repositoryDirectory',
    'compilerExecutable',
    'buildScript',
    'mavenSettings'
  ]) {
    if (typeof configuration[field] !== 'string' || (configuration[field] as string).includes('\0'))
      throw new Error('无效的复制配置。')
  }
  if (configuration.kind !== 'frontend' && configuration.kind !== 'maven')
    throw new Error('请选择项目类型。')
  if (!isAbsolute((configuration.compilerExecutable as string).trim()))
    throw new Error('请配置构建工具的完整路径。')
  if (
    configuration.kind === 'frontend' &&
    !/^[a-zA-Z0-9:_-]+$/.test(configuration.buildScript as string)
  )
    throw new Error('请输入有效的 npm 构建脚本名称。')
  for (const field of [
    'projectDirectory',
    'targetDirectory',
    ...(configuration.kind === 'maven' ? ['repositoryDirectory'] : [])
  ]) {
    const path = (configuration[field] as string).trim()
    if (!path || !isAbsolute(path))
      throw new Error(
        `${field === 'projectDirectory' ? '项目目录' : field === 'targetDirectory' ? '目标目录' : 'Maven 仓库'}必须是完整的绝对路径。`
      )
  }
  return {
    id: (configuration.id as string).slice(0, 100),
    name: (configuration.name as string).trim().slice(0, 100),
    kind: configuration.kind,
    projectDirectory: resolve((configuration.projectDirectory as string).trim()),
    targetDirectory: resolve((configuration.targetDirectory as string).trim()),
    repositoryDirectory: (configuration.repositoryDirectory as string).trim(),
    compilerExecutable: (configuration.compilerExecutable as string).trim(),
    buildScript: (configuration.buildScript as string).trim(),
    mavenSettings: (configuration.mavenSettings as string).trim()
  }
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path))
}

async function exists(path: string): Promise<boolean> {
  try {
    await fs.lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

// Resolving the nearest existing ancestor also detects junctions in a new destination path.
async function canonical(path: string): Promise<string> {
  let cursor = resolve(path)
  const missing: string[] = []
  while (!(await exists(cursor))) {
    const parent = dirname(cursor)
    if (parent === cursor) throw new Error('目标盘符或网络目录不存在。')
    missing.unshift(basename(cursor))
    cursor = parent
  }
  return join(await fs.realpath(cursor), ...missing)
}

async function requireDirectory(path: string, label: string): Promise<string> {
  try {
    if (!(await fs.stat(path)).isDirectory()) throw new Error('not-directory')
    return await fs.realpath(path)
  } catch {
    throw new Error(`${label}不存在或无法读取：${path}`)
  }
}

function describeError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ENOSPC') return '目标磁盘空间不足，复制未完成。'
  if (code === 'EACCES' || code === 'EPERM')
    return `文件访问被拒绝，请检查权限或文件占用。${(error as NodeJS.ErrnoException).path ?? ''}`
  if (code === 'ENAMETOOLONG') return '文件路径过长，请将目标目录改到盘符下较短的位置。'
  return error instanceof Error ? error.message : '复制失败，请重试。'
}

export class DependencyCopyService {
  private progress: CopyProgress = initialProgress()
  private plan: Plan | null = null
  private cancelled = false
  private lastEvent = 0
  private eventTimer: ReturnType<typeof setTimeout> | null = null
  private stopBuild: (() => void) | null = null
  constructor(
    private readonly publish: (progress: CopyProgress) => void = () => {
      /* No subscriber. */
    }
  ) {}

  getState(): CopyProgress {
    return { ...this.progress }
  }
  isBusy(): boolean {
    return ['analyzing', 'copying', 'validating', 'committing'].includes(this.progress.phase)
  }
  cancel(): boolean {
    if (!['analyzing', 'copying', 'validating'].includes(this.progress.phase)) return false
    this.cancelled = true
    this.stopBuild?.()
    return true
  }
  private checkCancellation(): void {
    if (this.cancelled) throw new Cancelled('已取消')
  }
  private emit(force = false): void {
    if (force || Date.now() - this.lastEvent > 120) {
      if (this.eventTimer) clearTimeout(this.eventTimer)
      this.eventTimer = null
      this.lastEvent = Date.now()
      this.publish(this.getState())
    } else if (!this.eventTimer) {
      this.eventTimer = setTimeout(() => {
        this.eventTimer = null
        this.emit(true)
      }, 125)
    }
  }

  async analyze(input: unknown): Promise<CopyPreview> {
    if (this.isBusy()) throw new Error('已有复制任务正在执行。')
    this.plan = null
    this.cancelled = false
    this.progress = { ...initialProgress(), phase: 'analyzing' }
    this.emit(true)
    try {
      const configuration = validateConfiguration(input)
      this.progress.configurationId = configuration.id
      const project = await requireDirectory(configuration.projectDirectory, '项目目录')
      const marker = join(project, configuration.kind === 'frontend' ? 'package.json' : 'pom.xml')
      if (!(await exists(marker)) || !(await fs.stat(marker)).isFile())
        throw new Error(`项目目录中没有 ${basename(marker)}。`)
      if (configuration.kind === 'frontend') {
        let manifest: { scripts?: Record<string, unknown> }
        try {
          manifest = JSON.parse(await fs.readFile(marker, 'utf8'))
        } catch {
          throw new Error('package.json 不是有效的 JSON 文件。')
        }
        if (typeof manifest.scripts?.[configuration.buildScript] !== 'string')
          throw new Error(`package.json 中没有 ${configuration.buildScript} 构建脚本。`)
      }
      if (
        !(await exists(configuration.compilerExecutable)) ||
        !(await fs.stat(configuration.compilerExecutable)).isFile()
      )
        throw new Error('构建工具不存在，请检查 npm 或 Maven 的路径。')
      const source = await requireDirectory(
        configuration.kind === 'frontend'
          ? join(project, 'node_modules')
          : configuration.repositoryDirectory,
        configuration.kind === 'frontend'
          ? 'node_modules（请先在联网环境安装依赖）'
          : 'Maven 本地仓库'
      )
      const destination = await canonical(
        join(
          configuration.targetDirectory,
          configuration.kind === 'frontend' ? 'node_modules' : 'repository'
        )
      )
      if (inside(source, destination) || inside(destination, source))
        throw new Error('源依赖目录与目标依赖目录不能相同或相互包含。')
      const requestedDestination = join(
        configuration.targetDirectory,
        configuration.kind === 'frontend' ? 'node_modules' : 'repository'
      )
      if (await exists(requestedDestination)) {
        const stat = await fs.lstat(requestedDestination)
        if (stat.isSymbolicLink() || !stat.isDirectory())
          throw new Error('目标依赖路径已存在，且不是普通目录。请选择其他目标目录。')
      }
      this.progress.destination = destination
      const entries: Entry[] = []
      const walk = async (
        directory: string,
        relativeDirectory: string,
        ancestors: Set<string>
      ): Promise<void> => {
        this.checkCancellation()
        const realDirectory = await fs.realpath(directory)
        if (ancestors.has(realDirectory)) throw new Error(`目录链接形成循环：${directory}`)
        const branch = new Set(ancestors).add(realDirectory)
        for (const item of await fs.readdir(directory, { withFileTypes: true })) {
          this.checkCancellation()
          const sourcePath = join(directory, item.name)
          const relativePath = join(relativeDirectory, item.name)
          this.progress.currentFile = relativePath
          const stat = await fs.lstat(sourcePath)
          if (stat.isSymbolicLink()) {
            let realTarget: string
            try {
              realTarget = await fs.realpath(sourcePath)
            } catch {
              throw new Error(`依赖目录中存在失效链接：${sourcePath}`)
            }
            const targetStat = await fs.stat(realTarget)
            if (inside(source, realTarget) && targetStat.isDirectory()) {
              entries.push({
                source: sourcePath,
                relative: relativePath,
                kind: 'link',
                size: 0,
                modified: stat.mtimeMs,
                linkTarget: relative(source, realTarget)
              })
            } else if (targetStat.isDirectory()) {
              if (inside(realTarget, destination) || inside(destination, realTarget))
                throw new Error(`外部目录链接与目标依赖目录相互包含：${sourcePath}`)
              entries.push({
                source: sourcePath,
                relative: relativePath,
                kind: 'directory',
                size: 0,
                modified: targetStat.mtimeMs
              })
              await walk(realTarget, relativePath, branch)
            } else if (targetStat.isFile()) {
              entries.push({
                source: realTarget,
                relative: relativePath,
                kind: 'file',
                size: targetStat.size,
                modified: targetStat.mtimeMs
              })
              this.progress.files++
              this.progress.bytes += targetStat.size
            } else throw new Error(`无法复制特殊文件：${sourcePath}`)
          } else if (stat.isDirectory()) {
            entries.push({
              source: sourcePath,
              relative: relativePath,
              kind: 'directory',
              size: 0,
              modified: stat.mtimeMs
            })
            await walk(sourcePath, relativePath, branch)
          } else if (stat.isFile()) {
            entries.push({
              source: sourcePath,
              relative: relativePath,
              kind: 'file',
              size: stat.size,
              modified: stat.mtimeMs
            })
            this.progress.files++
            this.progress.bytes += stat.size
          } else throw new Error(`无法复制特殊文件：${sourcePath}`)
          this.emit()
        }
      }
      await walk(source, '', new Set())
      this.checkCancellation()
      if (!this.progress.files) throw new Error('依赖目录为空，没有可复制的文件。')
      const preview: CopyPreview = {
        id: randomUUID(),
        kind: configuration.kind,
        source,
        destination,
        files: this.progress.files,
        bytes: this.progress.bytes,
        directories: entries.filter((entry) => entry.kind === 'directory').length,
        links: entries.filter((entry) => entry.kind === 'link').length,
        replacesExisting: await exists(destination),
        command: buildDescription(configuration)
      }
      this.plan = { preview, entries, configuration }
      this.progress.phase = 'ready'
      this.progress.currentFile = ''
      this.progress.command = preview.command
      this.emit(true)
      return preview
    } catch (error) {
      this.progress.phase = error instanceof Cancelled ? 'cancelled' : 'failed'
      this.progress.error = error instanceof Cancelled ? null : describeError(error)
      this.emit(true)
      throw new Error(error instanceof Cancelled ? '已取消' : this.progress.error!)
    }
  }

  async start(previewId: unknown): Promise<CopyProgress> {
    if (this.isBusy()) throw new Error('已有复制任务正在执行。')
    const plan = this.plan
    if (!plan || typeof previewId !== 'string' || plan.preview.id !== previewId)
      throw new Error('复制预览已失效，请重新检查目录。')
    this.plan = null
    this.cancelled = false
    this.progress = {
      ...initialProgress(),
      phase: 'copying',
      configurationId: plan.configuration.id,
      files: plan.preview.files,
      bytes: plan.preview.bytes,
      links: plan.preview.links,
      destination: plan.preview.destination,
      command: plan.preview.command
    }
    this.emit(true)
    const parent = dirname(plan.preview.destination)
    const stage = join(parent, `.opai-copy-${randomUUID()}`)
    const workspace = join(parent, `.opai-build-${randomUUID()}`)
    let stageCreated = false
    let backup: string | null = null
    let committed = false
    try {
      if (
        (await canonical(plan.preview.source)) !== plan.preview.source ||
        (await canonical(plan.preview.destination)) !== plan.preview.destination
      )
        throw new Error('源目录或目标目录的链接已变化，请重新检查。')
      await fs.mkdir(parent, { recursive: true })
      await fs.mkdir(stage)
      stageCreated = true
      for (const entry of plan.entries.filter((item) => item.kind === 'directory')) {
        this.checkCancellation()
        await fs.mkdir(join(stage, entry.relative), { recursive: true })
      }
      const files = plan.entries.filter((entry) => entry.kind === 'file')
      let index = 0
      let failure: unknown = null
      await Promise.all(
        Array.from({ length: Math.min(8, files.length) }, async () => {
          try {
            while (!failure) {
              this.checkCancellation()
              const entry = files[index++]
              if (!entry) return
              const before = await fs.stat(entry.source)
              if (
                !before.isFile() ||
                before.size !== entry.size ||
                before.mtimeMs !== entry.modified
              )
                throw new Error(`源文件已变化，请重新检查：${entry.source}`)
              this.progress.currentFile = entry.relative
              const targetFile = join(stage, entry.relative)
              await fs.copyFile(entry.source, targetFile)
              const [after, copied] = await Promise.all([
                fs.stat(entry.source),
                fs.stat(targetFile)
              ])
              if (
                after.size !== entry.size ||
                after.mtimeMs !== entry.modified ||
                copied.size !== entry.size
              )
                throw new Error(`文件在复制期间发生变化：${entry.source}`)
              await fs.utimes(targetFile, before.atime, before.mtime)
              this.progress.copiedFiles++
              this.progress.copiedBytes += entry.size
              this.emit()
            }
          } catch (error) {
            failure ??= error
          }
        })
      )
      if (failure) throw failure
      this.checkCancellation()
      for (const entry of plan.entries.filter((item) => item.kind === 'link')) {
        this.checkCancellation()
        if ((await fs.realpath(entry.source)) !== join(plan.preview.source, entry.linkTarget!))
          throw new Error(`依赖链接已变化，请重新检查：${entry.source}`)
        // Windows junctions need no developer mode and point into the final copied tree.
        const target = join(stage, entry.linkTarget!)
        const link = join(stage, entry.relative)
        await fs.symlink(
          process.platform === 'win32'
            ? target
            : relative(dirname(link), join(stage, entry.linkTarget!)),
          link,
          process.platform === 'win32' ? 'junction' : 'dir'
        )
      }
      this.checkCancellation()
      this.progress.phase = 'validating'
      this.progress.currentFile = '准备临时项目副本'
      this.emit(true)
      await prepareBuildWorkspace(
        plan.configuration.projectDirectory,
        workspace,
        [stage, workspace, plan.preview.source, plan.preview.destination],
        () => this.cancelled
      )
      if (plan.configuration.kind === 'frontend')
        await fs.symlink(
          stage,
          join(workspace, 'node_modules'),
          process.platform === 'win32' ? 'junction' : 'dir'
        )
      this.checkCancellation()
      this.progress.currentFile = plan.preview.command
      this.emit(true)
      const build = await launchOfflineBuild(plan.configuration, workspace, stage, (chunk) => {
        this.progress.log = (this.progress.log + chunk).slice(-60000)
        this.emit()
      })
      this.stopBuild = build.cancel
      if (this.cancelled) build.cancel()
      try {
        await build.completion
      } finally {
        this.stopBuild = null
      }
      this.checkCancellation()
      this.assertOwnedPath(parent, workspace, '.opai-build-')
      await fs.rm(workspace, { recursive: true, force: true })
      // Relocate Windows junctions only after verification has used the staged dependencies.
      if (process.platform === 'win32') {
        for (const entry of plan.entries.filter((item) => item.kind === 'link')) {
          const link = join(stage, entry.relative)
          if (!(await fs.lstat(link)).isSymbolicLink())
            throw new Error(`构建过程中改变了依赖链接：${entry.relative}`)
          await fs.unlink(link)
          await fs.symlink(join(plan.preview.destination, entry.linkTarget!), link, 'junction')
        }
      }
      await fs.mkdir(join(stage, '.opai'), { recursive: true })
      await writeLinkRestoration(
        stage,
        plan.entries
          .filter((entry) => entry.kind === 'link')
          .map((entry) => ({ from: entry.relative, to: entry.linkTarget! }))
      )
      const finalCommand =
        plan.configuration.kind === 'frontend'
          ? plan.preview.command
          : `mvn -B -o -s "${join(plan.preview.destination, '.opai', 'settings-offline.xml')}" "-Dmaven.repo.local=${plan.preview.destination}" install`
      await fs.writeFile(
        join(stage, '.opai', 'verification.json'),
        JSON.stringify(
          {
            verifiedAt: new Date().toISOString(),
            project: plan.configuration.projectDirectory,
            kind: plan.configuration.kind,
            compiler: plan.configuration.compilerExecutable,
            command: finalCommand,
            platform: process.platform,
            architecture: process.arch,
            repositoryScope:
              plan.configuration.kind === 'maven' ? 'entire-local-repository' : undefined
          },
          null,
          2
        ),
        'utf8'
      )
      this.checkCancellation()
      this.progress.phase = 'committing'
      this.progress.currentFile = ''
      this.emit(true)
      if ((await canonical(parent)) !== parent)
        throw new Error('目标目录的链接已变化，请重新检查。')
      if (await exists(plan.preview.destination)) {
        const stat = await fs.lstat(plan.preview.destination)
        if (!stat.isDirectory() || stat.isSymbolicLink())
          throw new Error('目标依赖目录已变化，请重新检查。')
        if (!plan.preview.replacesExisting)
          throw new Error('目标依赖目录刚刚被创建，请重新检查后再复制。')
        backup = join(
          parent,
          `.opai-backup-${basename(plan.preview.destination)}-${Date.now()}-${randomUUID().slice(0, 8)}`
        )
        this.assertOwnedPath(parent, backup, '.opai-backup-')
        await fs.rename(plan.preview.destination, backup)
        this.progress.backupDirectory = backup
      }
      this.assertOwnedPath(parent, stage, '.opai-copy-')
      await fs.rename(stage, plan.preview.destination)
      committed = true
      this.progress.command = finalCommand
      this.progress.phase = 'completed'
      this.emit(true)
      return this.getState()
    } catch (error) {
      this.stopBuild = null
      let message = describeError(error)
      try {
        this.assertOwnedPath(parent, workspace, '.opai-build-')
        await fs.rm(workspace, { recursive: true, force: true })
      } catch {
        message += ` 临时项目未能清理：${workspace}`
      }
      if (backup && !committed) {
        try {
          await fs.rename(backup, plan.preview.destination)
          this.progress.backupDirectory = null
        } catch {
          message += ` 原依赖保存在：${backup}`
        }
      }
      if (stageCreated && !committed) {
        try {
          this.assertOwnedPath(parent, stage, '.opai-copy-')
          await fs.rm(stage, { recursive: true, force: true })
        } catch {
          message += ` 临时目录未能清理：${stage}`
        }
      }
      const wasCancelled = this.cancelled || error instanceof Cancelled
      this.progress.phase = wasCancelled ? 'cancelled' : 'failed'
      this.progress.error = wasCancelled && message === '已取消' ? null : message
      this.progress.currentFile = ''
      this.emit(true)
      throw new Error(error instanceof Cancelled ? (this.progress.error ?? '已取消') : message)
    }
  }

  private assertOwnedPath(parent: string, path: string, prefix: string): void {
    if (dirname(resolve(path)) !== resolve(parent) || !basename(path).startsWith(prefix))
      throw new Error('临时目录检查失败，已停止文件操作。')
  }
}
