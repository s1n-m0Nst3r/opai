import { createHash, randomUUID } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import type { HostsErrorCode, HostsSnapshot } from '../../shared/hosts'
import { hostsMaxFileSize } from '../../shared/hosts'

const backupLimit = 10
const backupPattern = /^hosts-.+\.bak$/

export class HostsError extends Error {
  constructor(
    readonly code: HostsErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'HostsError'
  }
}

function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** hosts files are usually ANSI on Chinese Windows; fall back to GB18030 when UTF-8 decoding fails. */
function decode(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe)
    return new TextDecoder('utf-16le').decode(bytes.subarray(2))
  if (bytes[0] === 0xfe && bytes[1] === 0xff)
    return new TextDecoder('utf-16be').decode(bytes.subarray(2))
  const body =
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body)
  } catch {
    return new TextDecoder('gb18030').decode(body)
  }
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code
}

export class HostsStore {
  private lastBackup: string | null = null

  constructor(
    readonly filePath: string,
    readonly backupDirectory: string,
    private readonly canElevate = process.platform === 'win32'
  ) {}

  async read(): Promise<HostsSnapshot> {
    let bytes: Buffer | null = null
    let modifiedAt: string | null = null
    try {
      const stat = await fs.stat(this.filePath)
      if (!stat.isFile()) throw new HostsError('unavailable', 'hosts 路径不是普通文件。')
      if (stat.size > hostsMaxFileSize)
        throw new HostsError('unavailable', 'hosts 文件超过 1 MB，暂不支持编辑。')
      bytes = await fs.readFile(this.filePath)
      modifiedAt = stat.mtime.toISOString()
    } catch (error) {
      if (error instanceof HostsError) throw error
      if (errorCode(error) !== 'ENOENT') throw this.translate(error)
    }
    return {
      path: this.filePath,
      content: bytes ? decode(bytes) : '',
      exists: Boolean(bytes),
      writable: await this.isWritable(),
      digest: bytes ? digest(bytes) : '',
      modifiedAt,
      backupDirectory: this.backupDirectory,
      lastBackup: this.lastBackup,
      canElevate: this.canElevate,
      draft: null
    }
  }

  async write(content: unknown, expectedDigest: unknown): Promise<HostsSnapshot> {
    if (typeof content !== 'string') throw new HostsError('invalid', '无效的 hosts 内容。')
    if (typeof expectedDigest !== 'string') throw new HostsError('invalid', '缺少 hosts 校验信息。')
    const text = content.replace(/^\uFEFF/, '')
    if (Buffer.byteLength(text, 'utf8') > hostsMaxFileSize)
      throw new HostsError('invalid', 'hosts 内容超过 1 MB，无法保存。')
    if (text.includes('\0')) throw new HostsError('invalid', 'hosts 内容不能包含空字符。')

    let existing: Buffer | null = null
    try {
      existing = await fs.readFile(this.filePath)
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw this.translate(error)
    }
    if (existing && digest(existing) !== expectedDigest)
      throw new HostsError('conflict', 'hosts 文件已被其他程序修改，请刷新后重新编辑。')
    if (!existing && expectedDigest)
      throw new HostsError('conflict', 'hosts 文件已被删除，请刷新后重新编辑。')
    if (!existing) {
      try {
        await fs.mkdir(dirname(this.filePath), { recursive: true })
      } catch (error) {
        throw this.translate(error)
      }
    }
    if (!(await this.isWritable()))
      throw new HostsError('permission', '没有写入 hosts 文件的权限。请以管理员身份重新启动 opai。')

    const backup = existing ? await this.createBackup() : null
    try {
      await fs.writeFile(this.filePath, text, { encoding: 'utf8' })
    } catch (error) {
      if (backup) await fs.copyFile(backup, this.filePath).catch(() => undefined)
      throw this.translate(error)
    }
    return this.read()
  }

  private async isWritable(): Promise<boolean> {
    try {
      await fs.access(this.filePath, constants.W_OK)
      return true
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') return false
    }
    try {
      await fs.access(dirname(this.filePath), constants.W_OK)
      return true
    } catch {
      return false
    }
  }

  private async createBackup(): Promise<string> {
    await fs.mkdir(this.backupDirectory, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const path = join(this.backupDirectory, `hosts-${stamp}-${randomUUID().slice(0, 8)}.bak`)
    try {
      await fs.copyFile(this.filePath, path, constants.COPYFILE_EXCL)
    } catch (error) {
      throw this.translate(error, '无法创建 hosts 备份，未执行保存。')
    }
    this.lastBackup = path
    await this.pruneBackups()
    return path
  }

  private async pruneBackups(): Promise<void> {
    try {
      const files = (await fs.readdir(this.backupDirectory)).filter((name) =>
        backupPattern.test(name)
      )
      files.sort().reverse()
      await Promise.all(
        files.slice(backupLimit).map((name) => fs.unlink(join(this.backupDirectory, name)))
      )
    } catch {
      // Old backups are a convenience; failing to prune them must not fail a save.
    }
  }

  private translate(error: unknown, fallback = 'hosts 文件操作失败，请重试。'): Error {
    if (error instanceof HostsError) return error
    const code = errorCode(error)
    if (code === 'EACCES' || code === 'EPERM')
      return new HostsError(
        'permission',
        'Windows 拒绝写入 hosts 文件。请以管理员身份重新启动 opai。'
      )
    if (code === 'ENOENT') return new HostsError('unavailable', '找不到 hosts 文件或所在目录。')
    return new HostsError('unknown', fallback)
  }
}
