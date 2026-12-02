import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { TaskContext } from './task'
import type { ScanRecord } from './scan-store'
import { fsPath } from './paths'

export interface FileIdentity {
  size: number
  mtimeMs: number
}

export async function readIdentity(path: string): Promise<FileIdentity> {
  const stat = await fs.lstat(fsPath(path))
  return { size: stat.size, mtimeMs: Math.round(stat.mtimeMs) }
}

function isLockError(code: string | undefined): boolean {
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY'
}

export interface RemoveResult {
  status: 'ok' | 'skipped' | 'failed'
  reason: string | null
  locked: boolean
}

/** 永久删除（不经过回收站），删除前再次核对文件身份。 */
export async function removeFile(
  path: string,
  expected: { size: number; mtime: number }
): Promise<RemoveResult> {
  let identity: FileIdentity
  try {
    identity = await readIdentity(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT')
      return { status: 'skipped', reason: '文件已不存在，未执行删除。', locked: false }
    return { status: 'failed', reason: `无法读取文件：${code ?? '未知错误'}。`, locked: false }
  }
  if (identity.size !== expected.size || identity.mtimeMs !== expected.mtime) {
    return {
      status: 'skipped',
      reason: '文件大小或修改时间已变化，未执行删除。',
      locked: false
    }
  }
  try {
    await fs.unlink(fsPath(path))
    return { status: 'ok', reason: null, locked: false }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT')
      return { status: 'skipped', reason: '文件已不存在，未执行删除。', locked: false }
    if (isLockError(code))
      return {
        status: 'failed',
        reason: '文件被占用或拒绝访问（可能需要管理员权限）。',
        locked: true
      }
    return { status: 'failed', reason: `删除失败：${code ?? '未知错误'}。`, locked: false }
  }
}

export interface DeleteOptions {
  context: TaskContext
  rows: AsyncIterable<ScanRecord>
  /** 已完成备份并校验的文件（备份后删除模式）。 */
  verified?: Set<string>
}

/** 逐文件删除；单个失败不中断，结果写入结果索引。 */
export async function runDeleteRows(options: DeleteOptions): Promise<void> {
  const { context } = options
  for await (const row of options.rows) {
    context.check()
    if (options.verified && !options.verified.has(row.p)) continue
    context.setCurrent(row.p)
    const result = await removeFile(row.p, { size: row.s, mtime: row.m })
    if (result.status === 'ok') {
      await context.record({ p: row.p, s: 'ok', r: null, z: null, b: null, l: null })
    } else {
      await context.record({
        p: row.p,
        s: result.status,
        r: result.reason,
        z: null,
        b: null,
        l: null
      })
      if (result.locked) await recordLockCandidate(context, row)
    }
    context.advance(row.s, result.status, result.reason)
    context.publish()
  }
}

async function recordLockCandidate(context: TaskContext, row: ScanRecord): Promise<void> {
  const path = join(context.directory, 'locked.jsonl')
  await fs.appendFile(path, `${JSON.stringify({ p: row.p, s: row.s, m: row.m })}\n`, 'utf8')
}

export interface LockedFile {
  p: string
  s: number
  m: number
}

export async function readLockedFiles(directory: string): Promise<LockedFile[]> {
  try {
    const text = await fs.readFile(join(directory, 'locked.jsonl'), 'utf8')
    return text
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LockedFile)
  } catch {
    return []
  }
}
