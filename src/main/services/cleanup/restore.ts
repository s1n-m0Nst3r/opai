import { createHash, randomUUID } from 'node:crypto'
import { constants, createWriteStream, promises as fs } from 'node:fs'
import { finished } from 'node:stream/promises'
import { basename, dirname, join } from 'node:path'
import type {
  BackupVerdict,
  BatchInfo,
  CleanupTaskResult,
  ConflictPolicy,
  FileQuery,
  RestoreCheck,
  RestoreCheckRow,
  RestoreEntry,
  RestorePage,
  RestoreRequest,
  ZipListing
} from '../../../shared/cleanup'
import { cleanupLimits, extensionGroups, extensionOf } from '../../../shared/cleanup'
import type { HardwareUuidInfo } from './machine'
import {
  checkBatchCredential,
  credentialStatus,
  decodeCredential,
  readHardwareUuid
} from './machine'
import type { BatchHeader, FormatInfo } from './manifest'
import { listBatchEntries, readBatchManifest, readFormat } from './manifest'
import { iterateJsonl, JsonlWriter, readJsonlSlice } from './jsonl'
import { sortJsonl } from './sort'
import {
  fsPath,
  hasReparseAncestor,
  normalizeWindowsPath,
  renameForConflict,
  resolveRelativeTarget,
  temporarySibling,
  validateWindowsPath
} from './paths'
import type { TaskContext } from './task'
import { volumeIdentityForPath, listLocalDrives } from './win32'
import { ZipReader } from './zip/zip-reader'
import type { ZipCentralEntry } from './zip/zip-directory'

/** 磁盘索引行；字段名短，便于十万级条目分页。 */
interface IndexRow {
  id: string
  n: string
  e: string
  s: number
  m: number
  p: string
  v: string | null
  b: string | null
  eid: string | null
  z: string
  ver: number
  vo: string | null
  h: string | null
}

interface RestoreMeta {
  version: 1
  zipPath: string
  size: number
  mtimeMs: number
  format: 'opai' | 'plain'
  files: number
  bytes: number
  batches: BatchInfo[]
  warnings: string[]
  uuidDigest: string
}

function knownExtensions(): Set<string> {
  const set = new Set<string>()
  for (const group of extensionGroups) for (const ext of group.extensions) set.add(ext)
  return set
}

function dosToDate(dosDate: number, dosTime: number): number {
  const year = 1980 + ((dosDate >> 9) & 0x7f)
  const month = ((dosDate >> 5) & 0x0f) - 1
  const day = dosDate & 0x1f
  const hours = (dosTime >> 11) & 0x1f
  const minutes = (dosTime >> 5) & 0x3f
  const seconds = (dosTime & 0x1f) * 2
  return new Date(year, month, day, hours, minutes, seconds).getTime()
}

function toEntry(row: IndexRow): RestoreEntry {
  return {
    id: row.id,
    name: row.n,
    extension: row.e,
    size: row.s,
    path: row.p,
    modifiedAt: new Date(row.m).toISOString(),
    volume: row.v,
    batchId: row.b,
    entryId: row.eid,
    archivePath: row.z,
    version: row.ver,
    versionOf: row.vo
  }
}

function matchesSearch(row: IndexRow, needle: string): boolean {
  if (!needle) return true
  return row.n.toLowerCase().includes(needle) || row.p.toLowerCase().includes(needle)
}

function sortValue(row: IndexRow, sort: FileQuery['sort']): string | number {
  if (sort === 'size') return row.s
  if (sort === 'modified') return row.m
  if (sort === 'path') return row.p.toLowerCase()
  return row.n.toLowerCase()
}

/** 打开 ZIP 的还原索引（磁盘缓存，按 ZIP 大小/修改时间与 UUID 失效）。 */
export class RestoreStore {
  private snapshots: { key: string; path: string }[] = []

  private constructor(
    readonly directory: string,
    readonly zipPath: string,
    readonly meta: RestoreMeta,
    readonly indexPath: string
  ) {}

  static async open(zipPath: string, cacheRoot: string): Promise<RestoreStore> {
    const stat = await fs.stat(zipPath)
    const hash = createHash('sha1')
      .update(`${zipPath.toLowerCase()}|${stat.size}|${stat.mtimeMs}`)
      .digest('hex')
      .slice(0, 20)
    const directory = join(cacheRoot, hash)
    await fs.mkdir(directory, { recursive: true })
    const metaPath = join(directory, 'meta.json')
    const indexPath = join(directory, 'index.jsonl')
    const uuid = await readHardwareUuid()
    const uuidDigest = uuid.status === 'ok' ? uuid.digest : ''
    try {
      const meta = JSON.parse(await fs.readFile(metaPath, 'utf8')) as RestoreMeta
      if (
        meta.version === 1 &&
        meta.size === stat.size &&
        meta.mtimeMs === stat.mtimeMs &&
        meta.uuidDigest === uuidDigest
      )
        return new RestoreStore(directory, zipPath, meta, indexPath)
    } catch {
      /* 缓存不存在或已失效。 */
    }
    const meta = await buildIndex(zipPath, indexPath, uuid)
    await fs.writeFile(metaPath, JSON.stringify(meta), 'utf8')
    void pruneZipCache(cacheRoot, hash)
    return new RestoreStore(directory, zipPath, meta, indexPath)
  }

  listing(): ZipListing {
    return {
      zipPath: this.zipPath,
      format: this.meta.format,
      totalFiles: this.meta.files,
      totalBytes: this.meta.bytes,
      batches: this.meta.batches,
      warnings: this.meta.warnings
    }
  }

  private async snapshotFor(query: FileQuery, signal?: AbortSignal): Promise<string> {
    const key = `${query.sort}|${query.direction}|${query.search.trim().toLowerCase()}`
    const cached = this.snapshots.find((item) => item.key === key)
    if (cached) {
      try {
        await fs.access(cached.path)
        return cached.path
      } catch {
        this.snapshots = this.snapshots.filter((item) => item !== cached)
      }
    }
    const directory = join(this.directory, 'snapshots')
    await fs.mkdir(directory, { recursive: true })
    const hash = createHash('sha1').update(key).digest('hex').slice(0, 16)
    const output = join(directory, `${hash}.jsonl`)
    const needle = query.search.trim().toLowerCase()
    const result = await sortJsonl<IndexRow>({
      input: this.indexPath,
      output,
      workDirectory: directory,
      select: (row) => matchesSearch(row, needle),
      key: (row) => sortValue(row, query.sort),
      direction: query.direction,
      weight: (row) => row.s,
      signal
    })
    await fs.writeFile(
      `${output}.meta`,
      JSON.stringify({ rows: result.rows, bytes: result.weight })
    )
    this.snapshots.push({ key, path: output })
    while (this.snapshots.length > 4) {
      const removed = this.snapshots.shift()
      if (removed) {
        await fs.unlink(removed.path).catch(() => undefined)
        await fs.unlink(`${removed.path}.meta`).catch(() => undefined)
      }
    }
    return output
  }

  async page(query: FileQuery, signal?: AbortSignal): Promise<RestorePage> {
    const pageSize = Math.min(Math.max(1, query.pageSize), cleanupLimits.pageSizeMax)
    const page = Math.max(1, query.page)
    const snapshot = await this.snapshotFor(query, signal)
    let meta = { rows: this.meta.files, bytes: this.meta.bytes }
    try {
      meta = JSON.parse(await fs.readFile(`${snapshot}.meta`, 'utf8')) as typeof meta
    } catch {
      /* 使用整体统计。 */
    }
    const rows = await readJsonlSlice<IndexRow>(snapshot, (page - 1) * pageSize, pageSize, {
      maxLineBytes: cleanupLimits.maxManifestRecordBytes
    })
    return {
      rows: rows.map(toEntry),
      page,
      pageSize,
      total: meta.rows,
      totalBytes: this.meta.bytes,
      matchingBytes: meta.bytes,
      selected: 0,
      selectedBytes: 0,
      revision: 0,
      batches: this.meta.batches,
      format: this.meta.format,
      warnings: this.meta.warnings
    }
  }
}

/** 还原索引缓存只保留最近 8 个 ZIP，避免状态目录无限增长。 */
async function pruneZipCache(cacheRoot: string, current: string): Promise<void> {
  try {
    const entries = await fs.readdir(cacheRoot, { withFileTypes: true })
    const directories = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    if (directories.length <= 8) return
    const stats = await Promise.all(
      directories.map(async (name) => ({
        name,
        mtime: (await fs.stat(join(cacheRoot, name)).catch(() => ({ mtimeMs: 0 }))).mtimeMs
      }))
    )
    stats.sort((left, right) => right.mtime - left.mtime)
    for (const item of stats.slice(8)) {
      if (item.name === current) continue
      await fs
        .rm(join(cacheRoot, item.name), { recursive: true, force: true })
        .catch(() => undefined)
    }
  } catch {
    /* 缓存清理失败不影响还原。 */
  }
}

async function buildIndex(
  zipPath: string,
  indexPath: string,
  uuid: HardwareUuidInfo
): Promise<RestoreMeta> {
  const stat = await fs.stat(zipPath)
  const reader = await ZipReader.open(zipPath)
  const writer = new JsonlWriter(indexPath, cleanupLimits.maxManifestRecordBytes)
  const batches: BatchInfo[] = []
  const warnings: string[] = []
  const known = knownExtensions()
  let files = 0
  let bytes = 0
  let index = 0
  let formatInfo: FormatInfo | null = null
  try {
    const format = await readFormat(reader)
    formatInfo = format
    const batchEntries = await listBatchEntries(reader)
    const coveredEntries = new Set<string>()
    for (const batch of batchEntries) {
      if (batch.manifest.uncompressedSize > cleanupLimits.maxManifestBytes) {
        warnings.push(`批次 ${batch.batchId} 的清单超过大小限制，已跳过。`)
        continue
      }
      const manifest = await readBatchManifest(reader, batch.manifest, async (file) => {
        if (files >= cleanupLimits.maxEntries) throw new Error('ZIP 条目数量超过允许上限。')
        coveredEntries.add(file.zipEntry)
        await writer.write({
          id: `z${index++}`,
          n: basename(file.path),
          e: extensionOf(basename(file.path), known),
          s: file.size,
          m: file.mtime,
          p: file.path,
          v: file.volume,
          b: file.batchId,
          eid: file.entryId,
          z: file.zipEntry,
          ver: file.version,
          vo: file.versionOf,
          h: file.sha256
        } satisfies IndexRow)
        files++
        bytes += file.size
      })
      const header: BatchHeader | null = manifest.header
      let invalid = manifest.invalid
      if (!invalid && !header) invalid = '清单缺少批次头。'
      else if (header && header.batchId !== batch.batchId) invalid = '清单批次标识不一致。'
      if (invalid) warnings.push(`批次 ${batch.batchId}：${invalid}`)

      let credentialValue: string | null = null
      if (batch.credential) {
        try {
          const buffer = await reader.readSmall(
            batch.credential,
            cleanupLimits.maxManifestRecordBytes
          )
          credentialValue = buffer.toString('utf8')
        } catch {
          credentialValue = null
        }
      }
      const decoded = await decodeCredential(credentialValue)
      const credential = credentialStatus(decoded)
      let verdict: BackupVerdict = 'unconfirmed'
      let reason = decoded.status === 'ok' ? '' : decoded.reason
      let crossCheck: BatchInfo['hardwareCrossCheck'] = 'missing'
      if (invalid) {
        verdict = 'invalid'
        reason = invalid
      } else if (header) {
        const check = checkBatchCredential(
          decoded,
          { batchId: batch.batchId, manifestSha256: manifest.digest },
          uuid
        )
        verdict = check.verdict
        reason = check.reason
        crossCheck = check.hardwareCrossCheck
      }
      batches.push({
        batchId: batch.batchId,
        createdAt: header?.createdAt ?? '',
        files: manifest.files,
        bytes: manifest.totalBytes,
        machineName: header?.machineName ?? '',
        toolVersion: header?.toolVersion ?? '',
        verdict,
        verdictReason: reason,
        hardwareCrossCheck: crossCheck,
        credential
      })
    }

    for await (const entry of reader.entries()) {
      if (entry.name.startsWith('opai/')) continue
      if (coveredEntries.has(entry.name)) continue
      if (entry.name.startsWith('files/')) {
        warnings.push(`ZIP 包含未列入清单的条目：${entry.name}`)
        continue
      }
      const name = basename(entry.name)
      await writer.write({
        id: `z${index++}`,
        n: name,
        e: extensionOf(name, known),
        s: entry.uncompressedSize,
        m: dosToDate(entry.dosDate, entry.dosTime),
        p: entry.name,
        v: null,
        b: null,
        eid: null,
        z: entry.name,
        ver: 0,
        vo: null,
        h: null
      } satisfies IndexRow)
      files++
      bytes += entry.uncompressedSize
    }
  } finally {
    await writer.close()
    await reader.close()
  }
  return {
    version: 1,
    zipPath,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    format: formatInfo ? 'opai' : 'plain',
    files,
    bytes,
    batches,
    warnings,
    uuidDigest: uuid.status === 'ok' ? uuid.digest : ''
  }
}

export interface SelectionResolution {
  frozenPath: string
  files: number
  bytes: number
}

/** 把还原选择解析成磁盘冻结清单（不把全部条目放进内存）。 */
export async function resolveRestoreSelection(
  store: RestoreStore,
  request: RestoreRequest,
  workDirectory: string,
  signal?: AbortSignal
): Promise<SelectionResolution> {
  const path = join(workDirectory, `restore-${randomUUID()}.jsonl`)
  await fs.mkdir(workDirectory, { recursive: true })
  const writer = new JsonlWriter(path)
  let files = 0
  let bytes = 0
  if (Array.isArray(request.entries)) {
    if (request.entries.length > 10_000)
      throw new Error('手动选择的条目过多，请改用“选择全部筛选结果”。')
    const wanted = new Set(request.entries)
    if (!wanted.size) throw new Error('没有选择要还原的文件。')
    for await (const row of iterateJsonl<IndexRow>(store.indexPath, { signal })) {
      if (!wanted.has(row.id)) continue
      await writer.write(row)
      files++
      bytes += row.s
      wanted.delete(row.id)
      if (!wanted.size) break
    }
  } else {
    const needle = request.entries.query.search.trim().toLowerCase()
    for await (const row of iterateJsonl<IndexRow>(store.indexPath, { signal })) {
      if (!matchesSearch(row, needle)) continue
      await writer.write(row)
      files++
      bytes += row.s
    }
  }
  await writer.close()
  return { frozenPath: path, files, bytes }
}

function batchVerdict(store: RestoreStore, batchId: string | null): BatchInfo | null {
  if (!batchId) return null
  return store.meta.batches.find((batch) => batch.batchId === batchId) ?? null
}

function driveRoot(path: string): string {
  const match = /^([a-zA-Z]:)\\?/.exec(path)
  if (match) return `${match[1]}\\`
  const unc = /^(\\\\[^\\]+\\[^\\]+)\\/.exec(path)
  return unc ? `${unc[1]}\\` : path
}

async function targetFor(
  request: RestoreRequest,
  row: IndexRow
): Promise<{ target: string; problem: string | null }> {
  if (request.mode === 'custom') {
    if (!request.targetDirectory) return { target: '', problem: '未选择目标目录。' }
    try {
      const normalized = normalizeWindowsPath(request.targetDirectory)
      const original = row.p.replace(/\//g, '\\')
      let relative: string
      if (/^\\\\[^\\]/.test(original)) relative = `UNC\\${original.slice(2)}`
      else if (/^[a-zA-Z]:\\/.test(original))
        relative = `${original[0].toUpperCase()}\\${original.slice(3)}`
      else relative = original
      return { target: resolveRelativeTarget(normalized, relative), problem: null }
    } catch (error) {
      return { target: '', problem: error instanceof Error ? error.message : '目标路径无效。' }
    }
  }
  const problem = validateWindowsPath(row.p)
  return { target: row.p, problem: problem?.reason ?? null }
}

export interface CheckOptions {
  store: RestoreStore
  request: RestoreRequest
  workDirectory: string
  signal?: AbortSignal
}

/** 还原前逐项检查：批次、卷、路径与冲突；只返回摘要和有限的问题明细。 */
export async function checkRestore(options: CheckOptions): Promise<RestoreCheck> {
  const { store, request } = options
  const selection = await resolveRestoreSelection(
    store,
    request,
    options.workDirectory,
    options.signal
  )
  const volumes = new Map<string, string | null>()
  let ok = 0
  let blocked = 0
  let conflicts = 0
  let total = 0
  const rows: RestoreCheckRow[] = []
  const blockedBatches = new Map<
    string,
    { batchId: string; verdict: BackupVerdict; reason: string }
  >()

  for await (const row of iterateJsonl<IndexRow>(selection.frozenPath, {
    signal: options.signal
  })) {
    total++
    const reasons: string[] = []
    const { target, problem } = await targetFor(request, row)
    if (problem) reasons.push(problem)
    if (request.mode === 'original') {
      const batch = batchVerdict(store, row.b)
      if (!row.b) reasons.push('普通 ZIP 条目没有来源凭据，只能还原到指定目录。')
      else if (!batch) reasons.push('未找到所属批次的来源凭据。')
      else if (batch.verdict !== 'match') {
        reasons.push(`批次来源校验未通过：${batch.verdictReason || batch.verdict}。`)
        blockedBatches.set(batch.batchId, {
          batchId: batch.batchId,
          verdict: batch.verdict,
          reason: batch.verdictReason
        })
      }
      if (!row.v) reasons.push('备份没有记录来源卷标识，无法确认原盘符。')
      else {
        const root = driveRoot(row.p)
        const key = root.toLowerCase()
        let current = volumes.get(key)
        if (current === undefined) {
          const identity = await volumeIdentityForPath(root)
          current = identity?.volume ?? null
          volumes.set(key, current)
        }
        if (!current) reasons.push('无法确认原盘符当前对应的卷。')
        else if (current.toLowerCase() !== row.v.toLowerCase())
          reasons.push('原盘符当前指向其他卷。')
      }
    }
    let conflict = false
    if (!problem) {
      try {
        conflict = (await fs.lstat(fsPath(target))).isFile()
      } catch {
        conflict = false
      }
      if (conflict) conflicts++
      const ancestor = await hasReparseAncestor(dirname(target), target)
      if (ancestor) reasons.push(`目标路径包含重解析点：${ancestor}。`)
      try {
        let directory = dirname(target)
        while (directory && directory !== dirname(directory)) {
          try {
            await fs.access(fsPath(directory), constants.W_OK)
            break
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              directory = dirname(directory)
              continue
            }
            throw error
          }
        }
      } catch {
        reasons.push('目标目录没有写入权限。')
      }
    }
    const status = reasons.length ? 'blocked' : conflict ? 'conflict' : 'ok'
    if (reasons.length) blocked++
    else ok++
    if (status !== 'ok' && rows.length < 200)
      rows.push({
        entryId: row.id,
        path: row.p,
        targetPath: target || null,
        status,
        reasons,
        conflictWith: status === 'conflict' ? target : null
      })
    if (options.signal?.aborted)
      throw Object.assign(new Error('操作已取消。'), { code: 'CANCELLED' })
  }

  return {
    mode: request.mode,
    rows,
    total,
    ok,
    blocked,
    conflicts,
    originalAllowed: request.mode === 'original' && blocked === 0 && total > 0,
    blockedBatches: [...blockedBatches.values()]
  }
}

export interface RestoreRunOptions {
  context: TaskContext
  store: RestoreStore
  request: RestoreRequest
  frozenPath: string
  conflict: ConflictPolicy
  signal: AbortSignal
}

async function ensureDirectory(target: string): Promise<void> {
  const directory = dirname(target)
  const ancestor = await hasReparseAncestor(dirname(directory), directory)
  if (ancestor) throw new Error('目标目录包含重解析点。')
  await fs.mkdir(fsPath(directory), { recursive: true })
}

async function extractEntry(
  reader: ZipReader,
  entry: ZipCentralEntry,
  target: string,
  expectedSize: number,
  expectedSha: string | null,
  signal: AbortSignal,
  pendingPath: string
): Promise<void> {
  const temporary = temporarySibling(target, randomUUID().slice(0, 8))
  await fs.appendFile(pendingPath, `${JSON.stringify({ temp: temporary })}\n`, 'utf8')
  const stream = createWriteStream(fsPath(temporary), { flags: 'wx' })
  try {
    const result = await reader.extractTo(entry, stream, {
      signal,
      maxBytes: cleanupLimits.maxEntryBytes
    })
    await finished(stream)
    if (result.bytes !== expectedSize) throw new Error('解压大小与清单记录不一致。')
    if (expectedSha && result.sha256 !== expectedSha)
      throw new Error('解压内容的 SHA-256 与清单记录不一致。')
    await fs.rename(fsPath(temporary), fsPath(target))
  } catch (error) {
    stream.destroy()
    await fs.unlink(fsPath(temporary)).catch(() => undefined)
    throw error
  }
}

export async function runRestore(options: RestoreRunOptions): Promise<CleanupTaskResult> {
  const { context, store, request, signal } = options
  const reader = await ZipReader.open(store.zipPath)
  let totalBytes = 0
  const perDrive = new Map<string, number>()
  try {
    for await (const row of iterateJsonl<IndexRow>(options.frozenPath, { signal })) {
      totalBytes += row.s
      const root =
        request.mode === 'custom' && request.targetDirectory
          ? driveRoot(normalizeWindowsPath(request.targetDirectory))
          : driveRoot(row.p)
      perDrive.set(root, (perDrive.get(root) ?? 0) + row.s)
    }
  } catch (error) {
    await reader.close()
    throw error
  }
  context.setTotals(0, totalBytes)
  if (totalBytes > cleanupLimits.maxExtractBytes) {
    await reader.close()
    return context.finish('resource', '本次还原总量超过允许上限，已停止。')
  }
  try {
    const drives = await listLocalDrives()
    for (const [root, bytes] of perDrive) {
      const drive = drives.find((item) => item.root.toLowerCase() === root.toLowerCase())
      if (drive && drive.freeBytes < bytes + cleanupLimits.diskReserveBytes) {
        await reader.close()
        return context.finish(
          'resource',
          `目标磁盘 ${root} 剩余空间不足，需要 ${Math.ceil((bytes + cleanupLimits.diskReserveBytes) / 1024 / 1024)} MiB。`
        )
      }
    }
  } catch {
    /* 无法枚举磁盘时由写入错误兜底。 */
  }
  const pendingPath = join(context.directory, 'pending-restore.jsonl')
  let renameCounter = 1
  try {
    for await (const row of iterateJsonl<IndexRow>(options.frozenPath, { signal })) {
      context.check()
      context.setCurrent(row.p)
      try {
        const { target, problem } = await targetFor(request, row)
        if (problem) {
          await context.record({
            p: row.p,
            s: 'failed',
            r: problem,
            z: row.z,
            b: row.b,
            l: null
          })
          context.advance(row.s, 'failed', problem)
          continue
        }
        if (request.mode === 'original') {
          const batch = batchVerdict(store, row.b)
          if (!row.b || !batch || batch.verdict !== 'match') {
            const reason = batch
              ? `批次来源校验未通过：${batch.verdictReason || batch.verdict}。`
              : '缺少可验证的来源凭据。'
            await context.record({
              p: row.p,
              s: 'failed',
              r: reason,
              z: row.z,
              b: row.b,
              l: null
            })
            context.advance(row.s, 'failed', reason)
            continue
          }
          if (!row.v) {
            const reason = '缺少来源卷标识，未执行原位置还原。'
            await context.record({ p: row.p, s: 'failed', r: reason, z: row.z, b: row.b, l: null })
            context.advance(row.s, 'failed', reason)
            continue
          }
          const identity = await volumeIdentityForPath(driveRoot(row.p))
          if (!identity || identity.volume.toLowerCase() !== row.v.toLowerCase()) {
            const reason = '原盘符当前对应的卷与备份不一致，未执行原位置还原。'
            await context.record({ p: row.p, s: 'failed', r: reason, z: row.z, b: row.b, l: null })
            context.advance(row.s, 'failed', reason)
            continue
          }
        }
        const ancestor = await hasReparseAncestor(dirname(target), target)
        if (ancestor) throw new Error(`目标路径包含重解析点：${ancestor}。`)
        await ensureDirectory(target)

        let exists = false
        try {
          exists = (await fs.lstat(fsPath(target))).isFile()
        } catch {
          exists = false
        }
        if (exists && options.conflict === 'skip') {
          const reason = '目标位置已存在同名文件，已跳过。'
          await context.record({
            p: row.p,
            s: 'skipped',
            r: reason,
            z: row.z,
            b: row.b,
            l: null
          })
          context.advance(row.s, 'skipped', reason)
          continue
        }
        let finalTarget = target
        if (exists && options.conflict === 'rename') {
          finalTarget = renameForConflict(dirname(target), basename(target), renameCounter++)
        }
        const entry = await reader.findEntry(row.z)
        if (!entry) throw new Error('ZIP 中找不到对应条目。')
        if (entry.uncompressedSize !== row.s) throw new Error('ZIP 条目大小与清单记录不一致。')
        await extractEntry(reader, entry, finalTarget, row.s, row.h, signal, pendingPath)
        const stamp = new Date(row.m)
        await fs.utimes(fsPath(finalTarget), stamp, stamp).catch(() => undefined)
        await context.record({
          p: row.p,
          s: 'ok',
          r: finalTarget === target ? null : `已重命名为：${finalTarget}`,
          z: row.z,
          b: row.b,
          l: null
        })
        context.advance(row.s, 'ok')
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'CANCELLED' || code === 'RESOURCE') throw error
        const reason = error instanceof Error ? error.message : '还原失败。'
        await context.record({ p: row.p, s: 'failed', r: reason, z: row.z, b: row.b, l: null })
        context.advance(row.s, 'failed', reason)
      }
      context.publish()
    }
    const result = await context.finish('completed')
    result.zipPath = store.zipPath
    result.outputPath = request.targetDirectory ?? null
    await context.saveResult(result)
    return result
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'CANCELLED') return context.finish('cancelled', '已取消，未完成的临时文件已清理。')
    if (code === 'RESOURCE') return context.finish('resource', '内存预算不足，任务已安全终止。')
    return context.finish('failed', error instanceof Error ? error.message : '还原失败。')
  } finally {
    await reader.close()
  }
}
