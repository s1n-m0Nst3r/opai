import { promises as fs } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type {
  CleanupFile,
  FilePage,
  FileQuery,
  FrozenSummary,
  FreezeRequest,
  SelectionAction,
  SelectionSummary,
  TypeSelection
} from '../../../shared/cleanup'
import { cleanupLimits } from '../../../shared/cleanup'
import { iterateJsonl, JsonlWriter, readJsonlSlice } from './jsonl'
import { sortJsonl } from './sort'

/** 磁盘索引记录；字段名短以降低十万级文件的索引体积。 */
export interface ScanRecord {
  i: number
  n: string
  e: string
  s: number
  m: number
  p: string
  v: string | null
}

interface ScanMeta {
  files: number
  bytes: number
  selected: number
  selectedBytes: number
  revision: number
}

const blockBytes = 64 * 1024

/** 位图选择文件：只保留一个数据块，修改后按块回写。 */
class SelectionFile {
  private block = Buffer.alloc(0)
  private blockStart = -1
  private dirty = false

  constructor(
    private readonly path: string,
    readonly bytes: number
  ) {}

  private async flushBlock(): Promise<void> {
    if (!this.dirty || this.blockStart < 0 || !this.block.length) return
    const handle = await fs.open(this.path, 'r+')
    try {
      await handle.write(this.block, 0, this.block.length, this.blockStart)
    } finally {
      await handle.close()
    }
    this.dirty = false
  }

  private async ensure(bitIndex: number): Promise<boolean> {
    const blockIndex = Math.floor(bitIndex / (blockBytes * 8))
    const start = blockIndex * blockBytes
    if (start === this.blockStart) return true
    await this.flushBlock()
    if (start >= this.bytes) return false
    const length = Math.min(blockBytes, this.bytes - start)
    if (this.block.length !== length) this.block = Buffer.alloc(length)
    const handle = await fs.open(this.path, 'r')
    try {
      await handle.read(this.block, 0, length, start)
    } finally {
      await handle.close()
    }
    this.blockStart = start
    return true
  }

  async get(bitIndex: number): Promise<boolean> {
    if (!(await this.ensure(bitIndex))) return false
    const offset = bitIndex - this.blockStart
    const byte = offset >> 3
    if (byte >= this.block.length) return false
    return (this.block[byte] & (1 << (offset & 7))) !== 0
  }

  async set(bitIndex: number, value: boolean): Promise<boolean> {
    const desired = value === true
    if (!(await this.ensure(bitIndex))) return false
    const offset = bitIndex - this.blockStart
    const byte = offset >> 3
    if (byte >= this.block.length) return false
    const mask = 1 << (offset & 7)
    const current = (this.block[byte] & mask) !== 0
    if (current === desired) return false
    if (desired) this.block[byte] |= mask
    else this.block[byte] &= ~mask
    this.dirty = true
    return true
  }

  async flush(): Promise<void> {
    await this.flushBlock()
  }

  async clear(): Promise<void> {
    this.blockStart = -1
    this.dirty = false
    const handle = await fs.open(this.path, 'r+')
    try {
      const zero = Buffer.alloc(Math.min(blockBytes, Math.max(1, this.bytes)))
      for (let offset = 0; offset < this.bytes; offset += zero.length) {
        await handle.write(zero, 0, Math.min(zero.length, this.bytes - offset), offset)
      }
    } finally {
      await handle.close()
    }
  }
}

function matchesSearch(record: ScanRecord, needle: string): boolean {
  if (!needle) return true
  return record.n.toLowerCase().includes(needle) || record.p.toLowerCase().includes(needle)
}

function toFile(record: ScanRecord): CleanupFile {
  return {
    id: String(record.i),
    name: record.n,
    extension: record.e,
    size: record.s,
    path: record.p,
    modifiedAt: new Date(record.m).toISOString(),
    volume: record.v
  }
}

function sortValue(record: ScanRecord, sort: FileQuery['sort']): string | number {
  if (sort === 'size') return record.s
  if (sort === 'modified') return record.m
  if (sort === 'path') return record.p.toLowerCase()
  return record.n.toLowerCase()
}

export interface OpenScanOptions {
  directory: string
  scanId: string
  selection: TypeSelection
  roots: string[]
}

/** 单次扫描的磁盘索引：分页、排序快照、位图选择与冻结清单。 */
export class ScanStore {
  private readonly writer: JsonlWriter
  private selectionFile: SelectionFile
  private readonly meta: ScanMeta
  private nextId = 0
  private snapshots: { key: string; path: string }[] = []
  private closed = false

  private constructor(
    readonly directory: string,
    readonly scanId: string,
    writer: JsonlWriter,
    selectionFile: SelectionFile,
    meta: ScanMeta,
    readonly roots: string[],
    readonly selection: TypeSelection
  ) {
    this.writer = writer
    this.selectionFile = selectionFile
    this.meta = meta
  }

  static async create(options: OpenScanOptions): Promise<ScanStore> {
    await fs.mkdir(options.directory, { recursive: true })
    const meta: ScanMeta = { files: 0, bytes: 0, selected: 0, selectedBytes: 0, revision: 0 }
    return new ScanStore(
      options.directory,
      options.scanId,
      new JsonlWriter(join(options.directory, 'index.jsonl')),
      new SelectionFile(join(options.directory, 'selection.bin'), 0),
      meta,
      options.roots,
      options.selection
    )
  }

  get files(): number {
    return this.meta.files
  }

  get bytes(): number {
    return this.meta.bytes
  }

  async append(file: {
    name: string
    extension: string
    size: number
    modifiedAt: number
    path: string
    volume: string | null
  }): Promise<void> {
    if (this.closed) throw new Error('扫描索引已关闭。')
    if (this.meta.files >= cleanupLimits.maxEntries) throw new Error('文件数量超过索引上限。')
    await this.writer.write({
      i: this.nextId++,
      n: file.name,
      e: file.extension,
      s: file.size,
      m: file.modifiedAt,
      p: file.path,
      v: file.volume
    } satisfies ScanRecord)
    this.meta.files++
    this.meta.bytes += file.size
  }

  async finalize(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.writer.close()
    const bytes = Math.ceil(this.meta.files / 8)
    await fs.writeFile(join(this.directory, 'selection.bin'), Buffer.alloc(0))
    await fs.truncate(join(this.directory, 'selection.bin'), bytes)
    this.selectionFile = new SelectionFile(join(this.directory, 'selection.bin'), bytes)
    await this.saveMeta()
  }

  async abort(): Promise<void> {
    this.closed = true
    await this.writer.abort().catch(() => undefined)
  }

  private async saveMeta(): Promise<void> {
    await fs.writeFile(join(this.directory, 'meta.json'), JSON.stringify(this.meta), 'utf8')
  }

  private get indexPath(): string {
    return join(this.directory, 'index.jsonl')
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
    await fs.mkdir(join(this.directory, 'snapshots'), { recursive: true })
    const hash = createHash('sha1').update(key).digest('hex').slice(0, 16)
    const output = join(this.directory, 'snapshots', `${hash}.jsonl`)
    const needle = query.search.trim().toLowerCase()
    const result = await sortJsonl<ScanRecord>({
      input: this.indexPath,
      output,
      workDirectory: join(this.directory, 'snapshots'),
      select: (record) => matchesSearch(record, needle),
      key: (record) => sortValue(record, query.sort),
      direction: query.direction,
      weight: (record) => record.s,
      signal
    })
    this.snapshots.push({ key, path: output })
    while (this.snapshots.length > 4) {
      const removed = this.snapshots.shift()
      if (removed) {
        await fs.unlink(removed.path).catch(() => undefined)
        await fs.unlink(`${removed.path}.meta`).catch(() => undefined)
      }
    }
    await fs.writeFile(
      `${output}.meta`,
      JSON.stringify({ rows: result.rows, bytes: result.weight })
    )
    return output
  }

  private async snapshotMeta(path: string): Promise<{ rows: number; bytes: number }> {
    try {
      return JSON.parse(await fs.readFile(`${path}.meta`, 'utf8')) as {
        rows: number
        bytes: number
      }
    } catch {
      return { rows: 0, bytes: 0 }
    }
  }

  async query(query: FileQuery, signal?: AbortSignal): Promise<FilePage> {
    const pageSize = Math.min(Math.max(1, query.pageSize), cleanupLimits.pageSizeMax)
    const page = Math.max(1, query.page)
    const snapshot = await this.snapshotFor(query, signal)
    const meta = await this.snapshotMeta(snapshot)
    const rows = await readJsonlSlice<ScanRecord>(snapshot, (page - 1) * pageSize, pageSize, {
      maxLineBytes: cleanupLimits.maxManifestRecordBytes
    })
    const files: CleanupFile[] = []
    for (const row of rows) {
      const file = toFile(row)
      file.selected = await this.selectionFile.get(row.i)
      files.push(file)
    }
    return {
      rows: files,
      page,
      pageSize,
      total: meta.rows,
      totalBytes: this.meta.bytes,
      matchingBytes: meta.bytes,
      selected: this.meta.selected,
      selectedBytes: this.meta.selectedBytes,
      revision: this.meta.revision
    }
  }

  async selectionSummary(): Promise<SelectionSummary> {
    return {
      files: this.meta.selected,
      bytes: this.meta.selectedBytes,
      totalFiles: this.meta.files,
      totalBytes: this.meta.bytes,
      revision: this.meta.revision
    }
  }

  async select(action: SelectionAction, signal?: AbortSignal): Promise<SelectionSummary> {
    if (action.kind === 'clear') {
      await this.selectionFile.clear()
      this.meta.selected = 0
      this.meta.selectedBytes = 0
      this.meta.revision += 1
      await this.saveMeta()
      return this.selectionSummary()
    }

    if (action.kind === 'ids') {
      const wanted = new Set(
        action.ids
          .map((value) => Number(value))
          .filter((value) => Number.isInteger(value) && value >= 0 && value < this.meta.files)
      )
      if (!wanted.size) return this.selectionSummary()
      let changed = 0
      for await (const record of iterateJsonl<ScanRecord>(this.indexPath, { signal })) {
        if (!wanted.has(record.i)) continue
        const before = await this.selectionFile.get(record.i)
        if (before === action.selected) continue
        if (await this.selectionFile.set(record.i, action.selected)) {
          changed++
          if (action.selected) {
            this.meta.selected += 1
            this.meta.selectedBytes += record.s
          } else {
            this.meta.selected -= 1
            this.meta.selectedBytes -= record.s
          }
        }
      }
      await this.selectionFile.flush()
      if (changed) {
        this.meta.revision += 1
        await this.saveMeta()
      }
      return this.selectionSummary()
    }

    if (action.kind === 'page') {
      const snapshot = await this.snapshotFor(action.query, signal)
      const pageSize = Math.min(Math.max(1, action.query.pageSize), cleanupLimits.pageSizeMax)
      const page = Math.max(1, action.query.page)
      const rows = await readJsonlSlice<ScanRecord>(snapshot, (page - 1) * pageSize, pageSize)
      for (const row of rows) {
        if (await this.selectionFile.set(row.i, action.selected)) {
          this.meta.selected += action.selected ? 1 : -1
          this.meta.selectedBytes += action.selected ? row.s : -row.s
        }
      }
      await this.selectionFile.flush()
      this.meta.revision += 1
      await this.saveMeta()
      return this.selectionSummary()
    }

    const needle = action.query.search.trim().toLowerCase()
    let changed = 0
    for await (const record of iterateJsonl<ScanRecord>(this.indexPath, { signal })) {
      if (!matchesSearch(record, needle)) continue
      const before = await this.selectionFile.get(record.i)
      const next = action.kind === 'invert' ? !before : action.selected
      if (next === before) continue
      if (await this.selectionFile.set(record.i, next)) {
        changed += 1
        if (next) {
          this.meta.selected += 1
          this.meta.selectedBytes += record.s
        } else {
          this.meta.selected -= 1
          this.meta.selectedBytes -= record.s
        }
      }
    }
    await this.selectionFile.flush()
    if (changed) {
      this.meta.revision += 1
      await this.saveMeta()
    }
    return this.selectionSummary()
  }

  async freeze(request: FreezeRequest): Promise<FrozenSummary> {
    const freezeId = randomUUID()
    const directory = join(this.directory, 'freezes', freezeId)
    await fs.mkdir(directory, { recursive: true })
    const writer = new JsonlWriter(join(directory, 'list.jsonl'))
    let files = 0
    let bytes = 0
    for await (const record of iterateJsonl<ScanRecord>(this.indexPath)) {
      if (!(await this.selectionFile.get(record.i))) continue
      await writer.write(record)
      files++
      bytes += record.s
    }
    await writer.close()
    const summary: FrozenSummary = {
      freezeId,
      kind: request.kind,
      files,
      bytes,
      zipPath: request.fileName
        ? join(
            request.destinationDirectory ?? '',
            request.fileName.toLowerCase().endsWith('.zip')
              ? request.fileName
              : `${request.fileName}.zip`
          )
        : null,
      destinationDirectory: request.destinationDirectory ?? null,
      createdAt: new Date().toISOString(),
      scanId: this.scanId,
      append: request.append === true,
      conflict: request.conflict ?? 'skip'
    }
    await fs.writeFile(join(directory, 'meta.json'), JSON.stringify(summary), 'utf8')
    return summary
  }

  async readFrozen(freezeId: string): Promise<FrozenSummary> {
    return JSON.parse(
      await fs.readFile(join(this.directory, 'freezes', freezeId, 'meta.json'), 'utf8')
    ) as FrozenSummary
  }

  async frozenPath(freezeId: string): Promise<string> {
    return join(this.directory, 'freezes', freezeId, 'list.jsonl')
  }

  async *frozenRows(freezeId: string, signal?: AbortSignal): AsyncGenerator<ScanRecord> {
    yield* iterateJsonl<ScanRecord>(await this.frozenPath(freezeId), { signal })
  }
}
