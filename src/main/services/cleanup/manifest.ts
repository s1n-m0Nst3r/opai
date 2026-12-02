import { createHash } from 'node:crypto'
import { createReadStream, promises as fs } from 'node:fs'
import { basename } from 'node:path'
import { cleanupLimits } from '../../../shared/cleanup'
import { ZipReader } from './zip/zip-reader'
import type { ZipCentralEntry } from './zip/zip-directory'

export const formatEntry = 'opai/format.json'
export const batchPrefix = 'opai/batches/'

export interface FormatInfo {
  app: 'opai'
  kind: 'backup'
  formatVersion: 1
  toolVersion: string
  createdAt: string
}

export interface BatchHeader {
  type: 'batch'
  formatVersion: 1
  toolVersion: string
  batchId: string
  createdAt: string
  machineName: string
  credentialVersion: 1
  roots: string[]
  files: number
  bytes: number
}

export interface ManifestFile {
  type: 'file'
  entryId: string
  batchId: string
  path: string
  pathKind: 'drive' | 'unc'
  volume: string | null
  zipEntry: string
  size: number
  mtime: number
  sha256: string
  crc32: number
  version: number
  versionOf: string | null
}

export interface ManifestSummary {
  type: 'summary'
  files: number
  bytes: number
}

export type ManifestRecord = BatchHeader | ManifestFile | ManifestSummary

export function manifestEntryName(batchId: string): string {
  return `${batchPrefix}${batchId}/manifest.jsonl`
}

export function credentialEntryName(batchId: string): string {
  return `${batchPrefix}${batchId}/credential.bin`
}

export function batchIdFromManifest(name: string): string | null {
  if (!name.startsWith(batchPrefix) || !name.endsWith('/manifest.jsonl')) return null
  const batchId = name.slice(batchPrefix.length, name.length - '/manifest.jsonl'.length)
  return batchId && !batchId.includes('/') ? batchId : null
}

const invalidArchiveChars = /[<>:"|?*]/

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function stripControl(value: string): string {
  let result = ''
  for (const character of value) {
    const code = character.charCodeAt(0)
    result += code < 0x20 || code === 0x7f ? '_' : character
  }
  return result
}

function archiveSegment(segment: string): string {
  const cleaned = (hasControlCharacter(segment) ? stripControl(segment) : segment)
    .replace(invalidArchiveChars, '_')
    .replace(/[. ]+$/, '')
  if (!cleaned) return '_'
  const base = cleaned.split('.')[0]?.toUpperCase() ?? ''
  return /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(base) ? `_${cleaned}` : cleaned
}

/** ZIP 条目路径：批次数 + 来源磁盘 + 原目录层级。 */
export function archiveEntryName(batchId: string, volume: string | null, path: string): string {
  const normalized = path.replace(/\//g, '\\')
  let drive: string
  let rest: string
  if (/^\\\\[^\\]/.test(normalized)) {
    const parts = normalized.slice(2).split('\\')
    drive = `UNC/${archiveSegment(parts[0] ?? 'server')}/${archiveSegment(parts[1] ?? 'share')}`
    rest = parts.slice(2).join('\\')
  } else {
    drive = archiveSegment((normalized[0] ?? 'X').toUpperCase())
    rest = normalized.slice(3)
  }
  const segments = rest.split('\\').filter(Boolean).map(archiveSegment)
  const prefix = volume ? `${drive}` : drive
  return ['files', batchId, prefix, ...segments].join('/')
}

export function pathKind(path: string): 'drive' | 'unc' {
  return /^\\\\[^\\]/.test(path) ? 'unc' : 'drive'
}

export async function sha256File(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  const stream = createReadStream(path, { highWaterMark: cleanupLimits.chunkBytes })
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) throw Object.assign(new Error('操作已取消。'), { code: 'CANCELLED' })
      hash.update(chunk as Buffer)
    }
  } finally {
    stream.destroy()
  }
  return hash.digest('hex')
}

/** 读取所有批次的清单条目名（流式，不保留条目列表）。 */
export async function listBatchEntries(
  reader: ZipReader
): Promise<{ batchId: string; manifest: ZipCentralEntry; credential: ZipCentralEntry | null }[]> {
  const manifests = new Map<string, ZipCentralEntry>()
  const credentials = new Map<string, ZipCentralEntry>()
  for await (const entry of reader.entries()) {
    const batchId = batchIdFromManifest(entry.name)
    if (batchId) {
      manifests.set(batchId, entry)
      continue
    }
    if (entry.name.startsWith(batchPrefix) && entry.name.endsWith('/credential.bin')) {
      const id = entry.name.slice(batchPrefix.length, entry.name.length - '/credential.bin'.length)
      if (id && !id.includes('/')) credentials.set(id, entry)
    }
  }
  return [...manifests.entries()].map(([batchId, manifest]) => ({
    batchId,
    manifest,
    credential: credentials.get(batchId) ?? null
  }))
}

export interface ReadManifestResult {
  header: BatchHeader | null
  summary: ManifestSummary | null
  digest: string
  bytes: number
  files: number
  totalBytes: number
  invalid: string | null
}

/** 流式读取一个批次的清单，同时计算原始字节摘要。 */
export async function readBatchManifest(
  reader: ZipReader,
  entry: ZipCentralEntry,
  onFile: (file: ManifestFile) => Promise<void> | void,
  signal?: AbortSignal
): Promise<ReadManifestResult> {
  let header: BatchHeader | null = null
  let summary: ManifestSummary | null = null
  let files = 0
  let totalBytes = 0
  let invalid: string | null = null
  const digest = await reader.readLines(
    entry,
    { maxLineBytes: cleanupLimits.maxManifestRecordBytes, signal },
    async (line) => {
      if (!line.trim()) return
      let record: ManifestRecord
      try {
        record = JSON.parse(line) as ManifestRecord
      } catch {
        invalid = '清单包含无法解析的记录。'
        return
      }
      if (!record || typeof record !== 'object') {
        invalid = '清单记录类型无效。'
        return
      }
      if (record.type === 'batch') {
        if (header) invalid = '清单包含多个批次头。'
        header = record
      } else if (record.type === 'file') {
        if (
          typeof record.entryId !== 'string' ||
          typeof record.path !== 'string' ||
          typeof record.zipEntry !== 'string' ||
          typeof record.size !== 'number' ||
          typeof record.sha256 !== 'string' ||
          !/^[a-f0-9]{64}$/i.test(record.sha256)
        ) {
          invalid = '清单文件记录字段无效。'
          return
        }
        files++
        totalBytes += record.size
        await onFile(record)
      } else if (record.type === 'summary') {
        summary = record
      }
    }
  )
  return {
    header,
    summary,
    digest: digest.sha256,
    bytes: digest.bytes,
    files,
    totalBytes,
    invalid
  }
}

export async function readFormat(reader: ZipReader): Promise<FormatInfo | null> {
  const entry = await reader.findEntry(formatEntry)
  if (!entry) return null
  const buffer = await reader.readSmall(entry, 64 * 1024)
  try {
    const value = JSON.parse(buffer.toString('utf8')) as FormatInfo
    if (value?.app !== 'opai' || value.kind !== 'backup' || value.formatVersion !== 1) return null
    return value
  } catch {
    return null
  }
}

export async function writeTemporaryFile(
  directory: string,
  prefix: string,
  content: string | Buffer
): Promise<string> {
  await fs.mkdir(directory, { recursive: true })
  const path = `${directory}\\${prefix}-${process.pid}-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2)}.tmp`
  await fs.writeFile(path, content)
  return path
}

export function displayNameForZip(zipPath: string): string {
  return basename(zipPath)
}
