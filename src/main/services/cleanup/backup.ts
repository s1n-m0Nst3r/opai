import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { createReadStream } from 'node:fs'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createInflateRaw } from 'node:zlib'
import type { CleanupTaskResult, ConflictPolicy, FrozenSummary } from '../../../shared/cleanup'
import { cleanupLimits } from '../../../shared/cleanup'
import type { HardwareUuidInfo } from './machine'
import { buildCredentialPayload, encodeCredential } from './machine'
import type { ManifestFile } from './manifest'
import {
  archiveEntryName,
  credentialEntryName,
  formatEntry,
  listBatchEntries,
  manifestEntryName,
  pathKind,
  readBatchManifest,
  readFormat,
  sha256File
} from './manifest'
import { iterateJsonl, JsonlWriter } from './jsonl'
import type { ScanRecord } from './scan-store'
import { sortJsonl } from './sort'
import type { TaskContext } from './task'
import { removeFile } from './delete'
import { fsPath } from './paths'
import { HashCrcTransform } from './zip/digest'
import { ZipReader } from './zip/zip-reader'
import { ZipWriter } from './zip/zip-writer'

interface ExistingRow {
  p: string
  e: string
  v: number
}

interface PlanRow extends ScanRecord {
  eid: string
  ver: number
  vo: string | null
  renamed: boolean
  act: 'write' | 'skip'
  reason: string | null
}

interface WrittenRow {
  p: string
  z: string
  s: number
  m: number
  h: string
  lo: number
  ds: number
  cs: number
  eid: string
}

export interface BackupOptions {
  context: TaskContext
  freeze: FrozenSummary
  rows: AsyncIterable<ScanRecord>
  zipPath: string
  append: boolean
  conflict: ConflictPolicy
  deleteAfter: boolean
  toolVersion: string
  machineName: string
  hardwareUuid: HardwareUuidInfo
  workDirectory: string
  signal: AbortSignal
}

async function fileIdentity(path: string): Promise<{ size: number; mtime: number }> {
  const stat = await fs.lstat(fsPath(path))
  return { size: stat.size, mtime: Math.round(stat.mtimeMs) }
}

async function buildExistingIndex(
  zipPath: string,
  work: string
): Promise<{ latestPath: string; hasFormat: boolean; exists: boolean }> {
  try {
    await fs.access(zipPath)
  } catch {
    return { latestPath: '', hasFormat: false, exists: false }
  }
  const reader = await ZipReader.open(zipPath)
  const raw = join(work, 'existing-raw.jsonl')
  const writer = new JsonlWriter(raw)
  try {
    const format = await readFormat(reader)
    const batches = await listBatchEntries(reader)
    for (const batch of batches) {
      await readBatchManifest(reader, batch.manifest, async (file) => {
        await writer.write({ p: file.path.toLowerCase(), e: file.entryId, v: file.version })
      })
    }
    await writer.close()
    const sorted = join(work, 'existing-sorted.jsonl')
    await sortJsonl<ExistingRow>({
      input: raw,
      output: sorted,
      workDirectory: work,
      select: () => true,
      key: (row) => row.p
    })
    const latest = join(work, 'existing-latest.jsonl')
    const latestWriter = new JsonlWriter(latest)
    let current: ExistingRow | null = null
    for await (const row of iterateJsonl<ExistingRow>(sorted)) {
      if (current && row.p !== current.p) {
        await latestWriter.write(current)
        current = null
      }
      if (!current || row.v > current.v) current = row
    }
    if (current) await latestWriter.write(current)
    await latestWriter.close()
    await fs.unlink(raw).catch(() => undefined)
    await fs.unlink(sorted).catch(() => undefined)
    return { latestPath: latest, hasFormat: Boolean(format), exists: true }
  } finally {
    await reader.close()
  }
}

async function collectFrozen(options: BackupOptions): Promise<string> {
  const path = join(options.workDirectory, 'frozen.jsonl')
  const writer = new JsonlWriter(path)
  for await (const row of options.rows) {
    options.context.check()
    await writer.write(row)
  }
  await writer.close()
  return path
}

async function buildPlan(
  context: TaskContext,
  options: BackupOptions,
  existingLatest: string
): Promise<{ planPath: string; writes: number; bytes: number; skipped: number }> {
  const work = options.workDirectory
  const sortedNew = join(work, 'new-sorted.jsonl')
  await sortJsonl<ScanRecord>({
    input: await collectFrozen(options),
    output: sortedNew,
    workDirectory: work,
    select: () => true,
    key: (row) => row.p.toLowerCase(),
    weight: (row) => row.s,
    signal: options.signal
  })

  const planPath = join(work, 'plan.jsonl')
  const writer = new JsonlWriter(planPath)
  const existing = existingLatest
    ? iterateJsonl<ExistingRow>(existingLatest, { signal: options.signal })
    : null
  let head = existing ? await existing.next() : null
  let writes = 0
  let bytes = 0
  let skipped = 0

  for await (const row of iterateJsonl<ScanRecord>(sortedNew, { signal: options.signal })) {
    context.check()
    const key = row.p.toLowerCase()
    while (head && !head.done && head.value.p < key) head = await existing!.next()
    const conflict = head && !head.done && head.value.p === key ? (head.value as ExistingRow) : null
    const entryId = randomUUID()
    if (conflict && options.conflict === 'skip') {
      skipped++
      await writer.write({
        ...row,
        eid: entryId,
        ver: 0,
        vo: conflict.e,
        renamed: false,
        act: 'skip',
        reason: `ZIP 中已存在同名文件（版本 ${conflict.v}），已跳过。`
      } satisfies PlanRow)
      continue
    }
    writes++
    bytes += row.s
    await writer.write({
      ...row,
      eid: entryId,
      ver: conflict ? conflict.v + 1 : 1,
      vo: conflict?.e ?? null,
      renamed: Boolean(conflict && options.conflict === 'rename'),
      act: 'write',
      reason: null
    } satisfies PlanRow)
  }
  await writer.close()
  return { planPath, writes, bytes, skipped }
}

/** 从最终 ZIP 中按记录读取条目并校验摘要。 */
async function verifyZipEntry(
  zipPath: string,
  row: WrittenRow,
  signal: AbortSignal
): Promise<void> {
  const handle = await fs.open(zipPath, 'r')
  try {
    const header = Buffer.allocUnsafe(4)
    await handle.read(header, 0, 4, row.lo)
    if (header.readUInt32LE(0) !== 0x04034b50) throw new Error('ZIP 条目头校验失败。')
  } finally {
    await handle.close()
  }
  const source = createReadStream(zipPath, {
    start: row.ds,
    end: row.ds + Math.max(0, row.cs - 1),
    highWaterMark: cleanupLimits.chunkBytes
  })
  const inflate = createInflateRaw({ chunkSize: cleanupLimits.chunkBytes })
  const digest = new HashCrcTransform(cleanupLimits.maxEntryBytes)
  await pipeline(source, inflate, digest, new Writable({ write: (_c, _e, cb) => cb() }))
  const result = digest.result()
  if (signal.aborted) throw Object.assign(new Error('操作已取消。'), { code: 'CANCELLED' })
  if (result.bytes !== row.s) throw new Error('从 ZIP 读回的大小与备份记录不一致。')
  if (result.sha256 !== row.h) throw new Error('从 ZIP 读回的 SHA-256 与备份记录不一致。')
}

export async function runBackup(options: BackupOptions): Promise<CleanupTaskResult> {
  const { context, signal } = options
  const zipPath = options.zipPath
  const directory = dirname(zipPath)
  await fs.mkdir(directory, { recursive: true })
  const tempZip = join(directory, `.opai-backup-${randomUUID()}.zip.tmp`)
  const pendingPath = join(options.workDirectory, 'pending.json')
  await fs
    .writeFile(pendingPath, JSON.stringify({ tempZip, cdPath: `${tempZip}.cd` }), 'utf8')
    .catch(() => undefined)
  let writer: ZipWriter | null = null
  let committed = false

  try {
    context.setPhase('preparing', '读取现有 ZIP 与清单')
    const existing = await buildExistingIndex(zipPath, options.workDirectory)
    context.setPhase('preparing', '冻结本次处理清单')
    const plan = await buildPlan(context, options, existing.latestPath)
    context.setTotals(plan.writes, plan.bytes)
    context.publish(true)

    if (plan.writes === 0) {
      const result = await context.finish('completed', '没有可备份的文件。')
      return result
    }

    context.setPhase('writing', '写入 ZIP')
    writer = await ZipWriter.create(tempZip, options.append && existing.exists ? zipPath : null)
    if (!existing.hasFormat) {
      const format = {
        app: 'opai',
        kind: 'backup',
        formatVersion: 1,
        toolVersion: options.toolVersion,
        createdAt: new Date().toISOString()
      }
      const formatPath = join(options.workDirectory, 'format.json')
      const content = JSON.stringify(format)
      await fs.writeFile(formatPath, content, 'utf8')
      await writer.addFile(
        {
          name: formatEntry,
          sourcePath: formatPath,
          size: Buffer.byteLength(content, 'utf8'),
          mtime: new Date()
        },
        signal
      )
    }

    const batchId = randomUUID()
    const manifestPath = join(options.workDirectory, 'manifest.jsonl')
    const manifestWriter = new JsonlWriter(manifestPath, cleanupLimits.maxManifestRecordBytes)
    await manifestWriter.write({
      type: 'batch',
      formatVersion: 1,
      toolVersion: options.toolVersion,
      batchId,
      createdAt: new Date().toISOString(),
      machineName: options.machineName,
      credentialVersion: 1,
      roots: options.freeze.destinationDirectory ? [options.freeze.destinationDirectory] : [],
      files: plan.writes,
      bytes: plan.bytes
    })
    const writtenPath = join(options.workDirectory, 'written.jsonl')
    const writtenWriter = new JsonlWriter(writtenPath)
    let backupOk = 0
    let backupBytes = 0

    for await (const planRow of iterateJsonl<PlanRow>(plan.planPath, { signal })) {
      context.check()
      context.setCurrent(planRow.p)
      if (planRow.act === 'skip') {
        await context.record({
          p: planRow.p,
          s: 'skipped',
          r: planRow.reason,
          z: null,
          b: batchId,
          l: null
        })
        context.advance(planRow.s, 'skipped', planRow.reason)
        context.publish()
        continue
      }
      let identity: { size: number; mtime: number }
      try {
        identity = await fileIdentity(planRow.p)
      } catch (error) {
        const reason = `无法读取文件：${(error as NodeJS.ErrnoException).code ?? '未知错误'}。`
        await context.record({ p: planRow.p, s: 'failed', r: reason, z: null, b: batchId, l: null })
        context.advance(planRow.s, 'failed', reason)
        continue
      }
      if (identity.size !== planRow.s || identity.mtime !== planRow.m) {
        const reason = '文件在扫描后已变化，未写入 ZIP。'
        await context.record({
          p: planRow.p,
          s: 'skipped',
          r: reason,
          z: null,
          b: batchId,
          l: null
        })
        context.advance(planRow.s, 'skipped', reason)
        continue
      }
      const zipEntry = archiveEntryName(batchId, planRow.v, planRow.p)
      try {
        const result = await writer.addFile(
          {
            name: zipEntry,
            sourcePath: planRow.p,
            size: planRow.s,
            mtime: new Date(planRow.m)
          },
          signal
        )
        const manifestRow: ManifestFile = {
          type: 'file',
          entryId: planRow.eid,
          batchId,
          path: planRow.p,
          pathKind: pathKind(planRow.p),
          volume: planRow.v,
          zipEntry,
          size: result.size,
          mtime: planRow.m,
          sha256: result.sha256,
          crc32: result.crc32,
          version: planRow.ver,
          versionOf: planRow.vo
        }
        await manifestWriter.write(manifestRow)
        const row: WrittenRow = {
          p: planRow.p,
          z: zipEntry,
          s: result.size,
          m: planRow.m,
          h: result.sha256,
          lo: result.localOffset,
          ds: result.dataStart,
          cs: result.compressedSize,
          eid: planRow.eid
        }
        await writtenWriter.write(row)
        backupOk++
        backupBytes += result.size
        if (!options.deleteAfter)
          await context.record({ p: planRow.p, s: 'ok', r: null, z: zipEntry, b: batchId, l: null })
        if (options.deleteAfter) context.markProgress(result.size)
        else context.advance(result.size, 'ok')
        context.publish()
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOSPC') throw error
        if (code === 'CANCELLED') throw error
        const reason = `备份失败：${error instanceof Error ? error.message : '未知错误'}`
        await context.record({ p: planRow.p, s: 'failed', r: reason, z: null, b: batchId, l: null })
        context.advance(planRow.s, 'failed', reason)
        context.publish()
      }
    }

    await manifestWriter.write({ type: 'summary', files: backupOk, bytes: backupBytes })
    await manifestWriter.close()
    await writtenWriter.close()

    context.setPhase('writing', '写入批次清单与来源凭据')
    const manifestStat = await fs.stat(manifestPath)
    const manifestEntry = await writer.addFile(
      {
        name: manifestEntryName(batchId),
        sourcePath: manifestPath,
        size: manifestStat.size,
        mtime: new Date()
      },
      signal
    )
    const credential = buildCredentialPayload({
      batchId,
      manifestSha256: manifestEntry.sha256,
      hardwareUuid: options.hardwareUuid
    })
    const encoded = await encodeCredential(credential)
    const credentialPath = join(options.workDirectory, 'credential.bin')
    await fs.writeFile(credentialPath, encoded, 'utf8')
    await writer.addFile(
      {
        name: credentialEntryName(batchId),
        sourcePath: credentialPath,
        size: Buffer.byteLength(encoded, 'utf8'),
        mtime: new Date()
      },
      signal
    )

    const completion = await writer.finish()
    writer = null
    await fs.rename(tempZip, zipPath)
    committed = true
    await fs.unlink(pendingPath).catch(() => undefined)

    context.setPhase('verifying', '校验最终 ZIP 与清单')
    const verifyHandle = await ZipReader.open(zipPath)
    try {
      const manifest = await verifyHandle.findEntry(manifestEntryName(batchId))
      if (!manifest) throw new Error('最终 ZIP 中缺少批次清单。')
      const sink = new Writable({
        write: (_chunk: Buffer, _encoding: BufferEncoding, callback: () => void) => callback()
      })
      const digest = await verifyHandle.extractTo(manifest, sink)
      if (digest.sha256 !== manifestEntry.sha256) throw new Error('清单摘要与凭据绑定值不一致。')
      if (digest.bytes !== manifestStat.size) throw new Error('清单大小与写入记录不一致。')
    } finally {
      await verifyHandle.close()
    }

    if (options.deleteAfter) {
      for await (const row of iterateJsonl<WrittenRow>(writtenPath, { signal })) {
        context.check()
        context.setCurrent(row.p)
        try {
          await verifyZipEntry(zipPath, row, signal)
          const identity = await fileIdentity(row.p)
          if (identity.size !== row.s || identity.mtime !== row.m) {
            const reason = '备份后源文件已变化，保留源文件。'
            await context.record({
              p: row.p,
              s: 'skipped',
              r: reason,
              z: row.z,
              b: batchId,
              l: null
            })
            context.advance(row.s, 'skipped', reason)
            continue
          }
          const digest = await sha256File(row.p, signal)
          if (digest !== row.h) {
            const reason = '源文件内容与备份不一致，保留源文件。'
            await context.record({
              p: row.p,
              s: 'skipped',
              r: reason,
              z: row.z,
              b: batchId,
              l: null
            })
            context.advance(row.s, 'skipped', reason)
            continue
          }
          const removal = await removeFile(row.p, { size: row.s, mtime: row.m })
          await context.record({
            p: row.p,
            s: removal.status,
            r: removal.reason,
            z: row.z,
            b: batchId,
            l: null
          })
          context.advance(row.s, removal.status, removal.reason)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'CANCELLED' || code === 'RESOURCE') throw error
          const reason = `校验失败，未删除源文件：${
            error instanceof Error ? error.message : '未知错误'
          }`
          await context.record({ p: row.p, s: 'failed', r: reason, z: row.z, b: batchId, l: null })
          context.advance(row.s, 'failed', reason)
        }
        context.publish()
      }
    }

    const result = await context.finish('completed')
    result.zipPath = zipPath
    result.outputPath = zipPath
    result.bytes = completion.size
    await context.saveResult(result)
    return result
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (writer) await writer.abort().catch(() => undefined)
    if (!committed) await fs.unlink(tempZip).catch(() => undefined)
    if (code === 'CANCELLED') return context.finish('cancelled', '已取消，原 ZIP 未改动。')
    if (code === 'RESOURCE') return context.finish('resource', '内存预算不足，任务已安全终止。')
    const message =
      code === 'ENOSPC'
        ? '目标磁盘空间不足，未提交 ZIP。'
        : error instanceof Error
          ? error.message
          : '备份失败。'
    return context.finish('failed', message)
  }
}
