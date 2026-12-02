import { createHash, randomUUID } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import type {
  RegistryValue,
  StartupEntry,
  StartupPlatform,
  StartupPlatformEntry,
  StartupPlatformScan,
  StartupSnapshot,
  StartupStatus,
  TaskReference
} from '../../shared/startup'

interface Backup {
  version: 1
  id: string
  kind: 'approval' | 'run' | 'file' | 'task'
  item: StartupPlatformEntry
  replacement?: RegistryValue
  dataFile?: string
  digest?: string
}

const maxFileSize = 16 * 1024 * 1024
const conflict = '启动项或状态已发生变化。请刷新后重新检查。'
const backupConflict = '当前状态与 opai 保存的备份不一致，未覆盖原配置。'
const lower = (value: string): string => value.toLowerCase()
const hash = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
const sameValue = (
  a: RegistryValue | null | undefined,
  b: RegistryValue | null | undefined
): boolean => (!a && !b) || (!!a && !!b && a.kind === b.kind && a.value === b.value)

function key(item: StartupPlatformEntry): string {
  if (item.source === 'task') return JSON.stringify(['task', lower(item.location)])
  if (item.run)
    return JSON.stringify([item.source, item.scope, item.run.view, lower(item.run.name)])
  if (item.source === 'folder') return JSON.stringify([item.source, item.scope, lower(item.name)])
  return JSON.stringify([item.source, item.scope, lower(item.location), lower(item.name)])
}

function unchanged(a: StartupPlatformEntry, b: StartupPlatformEntry): boolean {
  return (
    key(a) === key(b) &&
    a.command === b.command &&
    a.location === b.location &&
    a.targetPath === b.targetPath &&
    a.status === b.status &&
    a.file?.path === b.file?.path &&
    sameValue(a.run?.value, b.run?.value) &&
    a.approval?.readable === b.approval?.readable &&
    sameValue(a.approval?.value, b.approval?.value) &&
    a.task?.enabled === b.task?.enabled &&
    a.task?.fingerprint === b.task?.fingerprint &&
    a.task?.reason === b.task?.reason
  )
}

function approvalBytes(value: RegistryValue): Buffer | null {
  if (value.kind.toLowerCase() !== 'binary') return null
  const bytes = Buffer.from(value.value, 'base64')
  if (
    bytes.toString('base64') !== value.value ||
    bytes.length !== 12 ||
    bytes.readUIntLE(1, 3) !== 0
  )
    return null
  return bytes
}

export function approvalStatus(value: RegistryValue | null): StartupStatus {
  if (!value) return 'enabled'
  switch (approvalBytes(value)?.[0]) {
    case 2:
    case 6:
      return 'enabled'
    case 3:
    case 7:
      return 'disabled'
    default:
      return 'unknown'
  }
}

function approvalValue(previous: RegistryValue | null, enabled: boolean): RegistryValue {
  const bytes = Buffer.alloc(12)
  const previousFlag = previous ? approvalBytes(previous)?.[0] : 2
  bytes[0] = ((previousFlag ?? 2) & ~1) | (enabled ? 0 : 1)
  if (!enabled) bytes.writeBigUInt64LE(BigInt(Date.now()) * 10000n + 116444736000000000n, 4)
  return { kind: 'Binary', value: bytes.toString('base64') }
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code
}

function validValue(value: unknown): value is RegistryValue {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as RegistryValue).kind === 'string' &&
    typeof (value as RegistryValue).value === 'string'
  )
}

function manageableTask(item: StartupPlatformEntry): TaskReference | null {
  const task = item.task
  if (
    !task ||
    task.reason !== null ||
    item.location !== task.path ||
    typeof task.path !== 'string' ||
    !/^\\[^\\/:\0]+(?:\\[^\\/:\0]+)*$/.test(task.path) ||
    task.path.split('\\').some((part) => part === '.' || part === '..') ||
    /^\\(?:Microsoft|Windows)(?:\\|$)/i.test(task.path) ||
    typeof task.enabled !== 'boolean' ||
    typeof task.fingerprint !== 'string' ||
    !/^[a-f\d]{64}$/.test(task.fingerprint)
  )
    return null
  return { path: task.path, enabled: task.enabled, fingerprint: task.fingerprint }
}

function validBackup(value: unknown, id: string): value is Backup {
  if (!value || typeof value !== 'object') return false
  const backup = value as Backup
  const item = backup.item
  if (
    backup.version !== 1 ||
    backup.id !== id ||
    !item ||
    !['run', 'folder', 'task'].includes(item.source) ||
    !['user', 'machine', 'unknown'].includes(item.scope) ||
    typeof item.name !== 'string' ||
    !item.name ||
    typeof item.command !== 'string' ||
    typeof item.location !== 'string' ||
    !(item.targetPath === null || typeof item.targetPath === 'string')
  )
    return false
  if (item.source === 'task') {
    return (
      backup.kind === 'task' && manageableTask(item)?.enabled === true && hash(key(item)) === id
    )
  }
  if (item.scope === 'unknown') return false
  if (
    item.source === 'run' &&
    (!item.run ||
      item.run.scope !== item.scope ||
      item.run.name !== item.name ||
      !['default', '32', '64'].includes(item.run.view) ||
      !validValue(item.run.value) ||
      !['string', 'expandstring'].includes(lower(item.run.value.kind)))
  )
    return false
  if (
    item.source === 'folder' &&
    (item.run !== null ||
      !item.file ||
      typeof item.file.path !== 'string' ||
      typeof item.file.directory !== 'string' ||
      basename(item.name) !== item.name ||
      /[:/\\\0]/.test(item.name))
  )
    return false
  if (hash(key(item)) !== id) return false
  if (backup.kind === 'run') return item.source === 'run'
  if (backup.kind === 'file')
    return (
      item.source === 'folder' &&
      typeof backup.dataFile === 'string' &&
      /^[a-f\d-]{36}\.startup-file$/.test(backup.dataFile) &&
      typeof backup.digest === 'string' &&
      /^[a-f\d]{64}$/.test(backup.digest)
    )
  const approval = item.approval
  return (
    backup.kind === 'approval' &&
    !!approval?.readable &&
    approval.ref.source === item.source &&
    approval.ref.name === item.name &&
    approval.ref.scope === item.scope &&
    (item.run
      ? approval.ref.view === item.run.view
      : approval.ref.view === 'default' ||
        (item.scope === 'machine' && approval.ref.view === '64')) &&
    (approval.value === null ||
      (validValue(approval.value) && approvalStatus(approval.value) === 'enabled')) &&
    validValue(backup.replacement) &&
    approvalStatus(backup.replacement) === 'disabled'
  )
}

export class StartupService {
  private visible = new Map<string, StartupPlatformEntry>()
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly platform: StartupPlatform,
    private readonly backupDirectory: string
  ) {}

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation)
    this.queue = result.catch(() => undefined)
    return result
  }

  private backupPath(id: string): string {
    return join(this.backupDirectory, `${id}.json`)
  }

  private async clearBackup(backup: Backup, warnings: string[]): Promise<void> {
    try {
      await fs.unlink(this.backupPath(backup.id)).catch((error) => {
        if (errorCode(error) !== 'ENOENT') throw error
      })
      if (backup.kind === 'file' && backup.dataFile)
        await fs.unlink(join(this.backupDirectory, backup.dataFile)).catch((error) => {
          if (errorCode(error) !== 'ENOENT') throw error
        })
    } catch {
      warnings.push('启动项已恢复，但备份文件未能清理。')
    }
  }

  private async checkedBackupFile(backup: Backup): Promise<string> {
    const path = join(this.backupDirectory, backup.dataFile!)
    const stat = await fs.lstat(path).catch(() => null)
    if (
      !stat?.isFile() ||
      stat.size > maxFileSize ||
      hash(await fs.readFile(path)) !== backup.digest
    )
      throw new Error('备份内容校验失败，无法修改启动文件。')
    return path
  }

  private sourceIncomplete(raw: StartupPlatformScan, item: StartupPlatformEntry): boolean {
    const source = item.run ? `${item.scope}:${item.run.view}:run` : `${item.scope}:folder`
    return raw.incomplete?.includes(source) ?? false
  }

  private async backups(warnings: string[]): Promise<Map<string, Backup | null>> {
    const records = new Map<string, Backup | null>()
    let names: string[]
    try {
      names = await fs.readdir(this.backupDirectory)
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return records
      throw new Error('无法读取启动项备份，未执行任何修改。')
    }
    for (const name of names) {
      if (!/^[a-f\d]{64}\.json$/.test(name)) continue
      const id = name.slice(0, 64)
      try {
        const file = this.backupPath(id)
        const stat = await fs.lstat(file)
        if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid backup file')
        const record: unknown = JSON.parse(await fs.readFile(file, 'utf8'))
        if (!validBackup(record, id)) throw new Error('Invalid backup record')
        records.set(id, record)
      } catch {
        records.set(id, null)
        warnings.push(`启动项备份无法读取：${name}。对应操作已停用。`)
      }
    }
    return records
  }

  private async save(backup: Backup): Promise<void> {
    await fs.mkdir(this.backupDirectory, { recursive: true })
    const temp = join(this.backupDirectory, `${randomUUID()}.tmp`)
    try {
      const file = await fs.open(temp, 'wx')
      try {
        await file.writeFile(JSON.stringify(backup), 'utf8')
        await file.sync()
      } finally {
        await file.close()
      }
      await fs.link(temp, this.backupPath(backup.id))
    } catch (error) {
      if (errorCode(error) === 'EEXIST') throw new Error(backupConflict)
      throw error
    } finally {
      await fs.unlink(temp).catch(() => undefined)
    }
  }

  private async scanPlatform(): Promise<{
    raw: StartupPlatformScan
    entries: Map<string, StartupPlatformEntry>
    backups: Map<string, Backup | null>
  }> {
    const raw = await this.platform.scan()
    const entries = new Map<string, StartupPlatformEntry>()
    for (const item of raw.entries) entries.set(hash(key(item)), item)
    const backups = await this.backups(raw.warnings)
    return { raw, entries, backups }
  }

  private view(
    item: StartupPlatformEntry,
    id: string,
    modern: boolean,
    backup?: Backup | null,
    absent = false
  ): StartupEntry {
    let status = item.status
    let reason: string | null = null
    if (item.source === 'runOnce') reason = '一次性启动项，仅供查看。'
    else if (backup === null) reason = '备份无法读取，不能安全修改。'
    else if (item.source === 'task') {
      const task = manageableTask(item)
      if (!task || absent)
        reason = item.task?.reason || '无法确认是可管理的第三方计划任务，仅供查看。'
      else {
        status = task.enabled ? 'enabled' : 'disabled'
        if (
          backup &&
          (backup.kind !== 'task' || backup.item.task?.fingerprint !== task.fingerprint)
        )
          reason = backupConflict
      }
    } else if (
      item.source === 'run' &&
      (!item.run || !['string', 'expandstring'].includes(lower(item.run.value.kind)))
    )
      reason = '此注册表值类型不支持修改。'
    else if (item.source === 'run' && !item.command.trim()) reason = '启动命令为空，仅供查看。'
    else if (item.source === 'folder' && (!item.file || item.scope === 'unknown'))
      reason = '未能确认启动文件夹位置。'
    else if (absent && backup && backup.kind !== 'approval') {
      status = 'disabled'
    } else if (modern) {
      status = item.approval?.readable ? approvalStatus(item.approval.value) : 'unknown'
      if (status === 'unknown') reason = '无法确认系统开关状态，暂不可修改。'
      else if (
        backup &&
        (!this.sameSource(item, backup.item) ||
          backup.kind !== 'approval' ||
          !(
            sameValue(item.approval?.value, backup.item.approval?.value) ||
            sameValue(item.approval?.value, backup.replacement)
          ))
      )
        reason = backupConflict
    } else {
      status = absent ? 'disabled' : 'enabled'
      if (
        backup &&
        (backup.kind === 'approval' || (!absent && !this.sameSource(item, backup.item)))
      )
        reason = backupConflict
    }
    return {
      id,
      name: item.name,
      source: item.source,
      scope: item.scope,
      command: item.command,
      location: item.location,
      targetPath: item.targetPath,
      status,
      canToggle: !reason,
      reason,
      trigger: item.trigger
    }
  }

  private sameSource(item: StartupPlatformEntry, original: StartupPlatformEntry): boolean {
    return (
      key(item) === key(original) &&
      item.command === original.command &&
      item.location === original.location &&
      item.file?.path === original.file?.path &&
      sameValue(item.run?.value, original.run?.value)
    )
  }

  private async snapshot(): Promise<StartupSnapshot> {
    const { raw, entries, backups } = await this.scanPlatform()
    const views = [...entries].map(([id, item]) => this.view(item, id, raw.modern, backups.get(id)))
    for (const [id, backup] of backups) {
      if (!backup || entries.has(id) || backup.kind === 'approval' || backup.kind === 'task')
        continue
      const item = backup.item
      entries.set(id, item)
      const view = this.view(item, id, raw.modern, backup, true)
      if (this.sourceIncomplete(raw, item)) {
        view.status = 'unknown'
        view.canToggle = false
        view.reason = '此来源未完整扫描，暂时无法确认原位置可恢复。'
      }
      views.push(view)
    }
    this.visible = entries
    return {
      entries: views.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
      warnings: raw.warnings
    }
  }

  scan(): Promise<StartupSnapshot> {
    return this.exclusive(() => this.snapshot())
  }

  revealPath(id: string): string | null {
    const item = this.visible.get(id)
    return item?.targetPath ?? item?.file?.path ?? null
  }

  setEnabled(id: string, enabled: boolean): Promise<StartupSnapshot> {
    return this.exclusive(async () => {
      const displayed = this.visible.get(id)
      if (!displayed) throw new Error('启动项已失效，请刷新列表。')
      const { raw, entries, backups } = await this.scanPlatform()
      const actual = entries.get(id)
      const backup = backups.get(id)
      const item = actual ?? backup?.item
      if (!item || !unchanged(displayed, item)) throw new Error(conflict)
      if (!actual && this.sourceIncomplete(raw, item))
        throw new Error('此来源未完整扫描，无法安全恢复。')
      const view = this.view(item, id, raw.modern, backup, !actual)
      if (!view.canToggle) throw new Error(view.reason ?? conflict)
      if ((view.status === 'enabled') === enabled) throw new Error(conflict)
      const warnings: string[] = []

      if (item.source === 'task') {
        const task = actual && manageableTask(actual)
        if (!task) throw new Error(conflict)
        if (!enabled && !backup) await this.save({ version: 1, id, kind: 'task', item })
        await this.platform.setTaskEnabled(task, enabled)
        if (enabled && backup) await this.clearBackup(backup, warnings)
      } else if (raw.modern && (actual || backup?.kind === 'approval')) {
        const approval = item.approval!
        if (enabled && backup?.kind === 'approval') {
          if (!sameValue(approval.value, backup.replacement)) throw new Error(backupConflict)
          if (backup.item.approval?.value)
            await this.platform.setApproval(
              approval.ref,
              approval.value,
              backup.item.approval.value,
              item.run?.value
            )
          else await this.platform.deleteApproval(approval.ref, approval.value!, item.run?.value)
          await this.clearBackup(backup, warnings)
        } else if (enabled) {
          await this.platform.setApproval(
            approval.ref,
            approval.value,
            approvalValue(approval.value, true),
            item.run?.value
          )
        } else {
          const replacement = backup?.replacement ?? approvalValue(approval.value, false)
          if (!backup) await this.save({ version: 1, id, kind: 'approval', item, replacement })
          await this.platform.setApproval(
            approval.ref,
            approval.value,
            replacement,
            item.run?.value
          )
        }
      } else if (item.source === 'run') {
        if (enabled) {
          if (actual || backup?.kind !== 'run') throw new Error(conflict)
          await this.platform.restoreRun(item.run!, item.run!.value)
          await this.clearBackup(backup, warnings)
        } else {
          if (!actual) throw new Error(conflict)
          if (!backup) await this.save({ version: 1, id, kind: 'run', item })
          await this.platform.deleteRun(item.run!, item.run!.value)
        }
      } else {
        const file = await this.folderPath(raw, item)
        if (enabled) {
          if (actual || backup?.kind !== 'file') throw new Error(conflict)
          const copy = await this.checkedBackupFile(backup)
          try {
            await fs.copyFile(copy, file, constants.COPYFILE_EXCL)
          } catch (error) {
            if (errorCode(error) === 'EEXIST') throw new Error(backupConflict)
            throw error
          }
          await this.clearBackup(backup, warnings)
        } else {
          if (!actual) throw new Error(conflict)
          const stat = await fs.lstat(file)
          if (!stat.isFile() || stat.size > maxFileSize)
            throw new Error('仅支持备份不超过 16 MB 的普通启动文件。')
          const bytes = await fs.readFile(file)
          const digest = hash(bytes)
          if (
            bytes.length > maxFileSize ||
            (backup && (backup.kind !== 'file' || backup.digest !== digest))
          )
            throw new Error(backupConflict)
          if (backup) await this.checkedBackupFile(backup)
          else {
            await fs.mkdir(this.backupDirectory, { recursive: true })
            const dataFile = `${randomUUID()}.startup-file`
            const path = join(this.backupDirectory, dataFile)
            const record: Backup = { version: 1, id, kind: 'file', item, dataFile, digest }
            await fs.copyFile(file, path, constants.COPYFILE_EXCL)
            try {
              await this.checkedBackupFile(record)
              await this.save(record)
            } catch (error) {
              await fs.unlink(path).catch(() => undefined)
              throw error
            }
          }
          const latest = await fs.lstat(file)
          if (
            !latest.isFile() ||
            latest.ino !== stat.ino ||
            latest.mtimeMs !== stat.mtimeMs ||
            latest.size !== stat.size ||
            hash(await fs.readFile(file)) !== digest
          )
            throw new Error(conflict)
          await fs.unlink(file)
        }
      }
      try {
        const snapshot = await this.snapshot()
        snapshot.warnings.push(...warnings)
        return snapshot
      } catch {
        throw new Error('启动配置已修改，但未能刷新列表。请重新扫描确认状态。')
      }
    })
  }

  private async folderPath(raw: StartupPlatformScan, item: StartupPlatformEntry): Promise<string> {
    const configured = item.scope === 'unknown' ? null : raw.folders[item.scope]
    if (
      !configured ||
      !isAbsolute(configured) ||
      !item.file ||
      !item.name ||
      /[:/\\\0]/.test(item.name) ||
      item.name === '.' ||
      item.name === '..' ||
      lower(resolve(configured)) !== lower(resolve(item.file.directory)) ||
      lower(join(resolve(configured), item.name)) !== lower(resolve(item.file.path))
    )
      throw new Error('启动文件夹位置已变化，未执行修改。')
    const directory = await fs.realpath(configured)
    return join(directory, item.name)
  }
}
