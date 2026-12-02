import { createReadStream, promises as fs } from 'node:fs'
import { createHash } from 'node:crypto'
import { Writable } from 'node:stream'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createInflateRaw } from 'node:zlib'
import { HashCrcTransform } from './digest'
import {
  iterateCentralDirectory,
  readDirectoryInfo,
  readLocalEntry,
  ZipFileReader
} from './zip-directory'
import type { ZipCentralEntry, ZipDirectoryInfo, ZipLocalEntry } from './zip-directory'

export interface ExtractOptions {
  signal?: AbortSignal
  /** 按实际流经的数据执行上限；0 表示由调用方另行控制。 */
  maxBytes?: number
  /** 为 false 时不校验目录中的大小与 CRC（仅用于诊断）。 */
  verify?: boolean
}

export interface ExtractResult {
  bytes: number
  sha256: string
  crc32: number
}

const chunkSize = 64 * 1024

export class ZipReader {
  private constructor(
    private readonly handle: fs.FileHandle,
    private readonly fileSize: number,
    readonly info: ZipDirectoryInfo,
    readonly zipPath: string
  ) {}

  static async open(zipPath: string): Promise<ZipReader> {
    const handle = await fs.open(zipPath, 'r')
    try {
      const stat = await handle.stat()
      if (!stat.isFile()) throw new Error('不是普通文件。')
      const info = await readDirectoryInfo(handle, stat.size)
      return new ZipReader(handle, stat.size, info, zipPath)
    } catch (error) {
      await handle.close().catch(() => undefined)
      throw error
    }
  }

  entries(): AsyncGenerator<ZipCentralEntry> {
    return iterateCentralDirectory(this.handle, this.fileSize, this.info)
  }

  async findEntry(name: string): Promise<ZipCentralEntry | null> {
    for await (const entry of this.entries()) if (entry.name === name) return entry
    return null
  }

  async localHeader(entry: ZipCentralEntry): Promise<ZipLocalEntry> {
    return readLocalEntry(this.handle, this.fileSize, entry)
  }

  private async createStream(
    entry: ZipCentralEntry,
    signal?: AbortSignal
  ): Promise<{ stream: Readable; local: ZipLocalEntry }> {
    const local = await readLocalEntry(this.handle, this.fileSize, entry)
    if (local.name !== entry.name) throw new Error('ZIP 条目名称与本地记录不一致。')
    if (local.method !== 0 && local.method !== 8)
      throw new Error(`不支持的 ZIP 压缩方式：${local.method}。`)
    const raw = createReadStream(this.zipPath, {
      start: local.dataStart,
      end: local.dataStart + Math.max(0, local.compressedSize - 1),
      highWaterMark: chunkSize
    })
    const stream: Readable =
      local.method === 8 ? (raw.pipe(createInflateRaw({ chunkSize })) as Readable) : raw
    if (signal) {
      const abort = (): void => {
        stream.destroy(new Error('操作已取消。'))
      }
      signal.addEventListener('abort', abort, { once: true })
      stream.once('close', () => signal.removeEventListener('abort', abort))
    }
    return { stream, local }
  }

  /** 流式解压到目标写入器，并校验大小与 CRC。 */
  async extractTo(
    entry: ZipCentralEntry,
    destination: Writable,
    options: ExtractOptions = {}
  ): Promise<ExtractResult> {
    const { stream } = await this.createStream(entry, options.signal)
    const digest = new HashCrcTransform(options.maxBytes ?? 0)
    await pipeline(stream, digest, destination)
    const result = digest.result()
    if (options.verify !== false) {
      if (result.bytes !== entry.uncompressedSize)
        throw new Error(
          `ZIP 条目实际大小与目录记录不一致（${result.bytes} / ${entry.uncompressedSize}）。`
        )
      if (result.crc32 !== entry.crc32) throw new Error('ZIP 条目 CRC 校验失败。')
    }
    return result
  }

  /** 只读取很小的条目（如来源凭据），超过上限立即停止。 */
  async readSmall(entry: ZipCentralEntry, limit: number): Promise<Buffer> {
    if (entry.uncompressedSize > limit) throw new Error('ZIP 条目超过允许的读取上限。')
    const chunks: Buffer[] = []
    let size = 0
    const sink = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        size += chunk.length
        if (size > limit) {
          callback(new Error('ZIP 条目超过允许的读取上限。'))
          return
        }
        chunks.push(Buffer.from(chunk))
        callback()
      }
    })
    await this.extractTo(entry, sink, { maxBytes: limit })
    return Buffer.concat(chunks, size)
  }

  /** 按行流式读取（JSONL），单行长度超限即报错，不缓整文件。 */
  async readLines(
    entry: ZipCentralEntry,
    options: { maxLineBytes: number; signal?: AbortSignal; digest?: boolean },
    onLine: (line: string, index: number) => Promise<void> | void
  ): Promise<{ sha256: string; bytes: number }> {
    const { stream } = await this.createStream(entry, options.signal)
    const hash = options.digest === false ? null : createHash('sha256')
    let bytes = 0
    let pending = Buffer.alloc(0)
    let index = 0
    for await (const chunk of stream) {
      const bufferChunk = chunk as Buffer
      hash?.update(bufferChunk)
      bytes += bufferChunk.length
      let buffer = Buffer.concat([pending, bufferChunk])
      let newline = buffer.indexOf(0x0a)
      while (newline >= 0) {
        const line = buffer.subarray(0, newline)
        buffer = buffer.subarray(newline + 1)
        if (line.length > options.maxLineBytes) throw new Error('清单记录超过允许大小。')
        await onLine(line.toString('utf8').replace(/\r$/, ''), index++)
        newline = buffer.indexOf(0x0a)
      }
      if (buffer.length > options.maxLineBytes) throw new Error('清单记录超过允许大小。')
      pending = buffer
    }
    if (pending.length) {
      if (pending.length > options.maxLineBytes) throw new Error('清单记录超过允许大小。')
      await onLine(pending.toString('utf8').replace(/\r$/, ''), index++)
    }
    return { sha256: hash?.digest('hex') ?? '', bytes }
  }

  /** 顺序读取中央目录，供构建磁盘索引使用。 */
  async buildIndex(write: (line: string) => Promise<void>, signal?: AbortSignal): Promise<number> {
    let count = 0
    for await (const entry of this.entries()) {
      if (signal?.aborted) throw Object.assign(new Error('操作已取消。'), { code: 'CANCELLED' })
      await write(
        JSON.stringify({
          n: entry.name,
          m: entry.method,
          f: entry.flags,
          c: entry.crc32,
          cs: entry.compressedSize,
          us: entry.uncompressedSize,
          o: entry.localOffset
        })
      )
      count++
    }
    return count
  }

  async close(): Promise<void> {
    await this.handle.close().catch(() => undefined)
  }
}

/** 读取 ZIP 内指定名称条目的全部内容到有界 Buffer（仅限小文件）。 */
export async function readZipSmallEntry(
  zipPath: string,
  name: string,
  limit: number
): Promise<Buffer | null> {
  const reader = await ZipReader.open(zipPath)
  try {
    const entry = await reader.findEntry(name)
    if (!entry) return null
    return await reader.readSmall(entry, limit)
  } finally {
    await reader.close()
  }
}

/** 流式读取 ZIP 内的 JSONL 清单。 */
export async function readZipManifest(
  zipPath: string,
  name: string,
  maxLineBytes: number,
  onLine: (line: string, index: number) => Promise<void> | void,
  signal?: AbortSignal
): Promise<number> {
  const reader = await ZipReader.open(zipPath)
  try {
    const entry = await reader.findEntry(name)
    if (!entry) return 0
    let count = 0
    await reader.readLines(entry, { maxLineBytes, signal }, async (line) => {
      count++
      await onLine(line, count - 1)
    })
    return count
  } finally {
    await reader.close()
  }
}

/** 直接定位条目在 ZIP 中的字节区间（用于诊断与导出）。 */
export async function describeZipEntry(zipPath: string, name: string): Promise<string | null> {
  const handle = await fs.open(zipPath, 'r')
  try {
    const stat = await handle.stat()
    const info = await readDirectoryInfo(handle, stat.size)
    const reader = new ZipFileReader(handle, stat.size, info.cdOffset)
    void reader
    for await (const entry of iterateCentralDirectory(handle, stat.size, info))
      if (entry.name === name) return `${entry.localOffset}+${entry.compressedSize}`
    return null
  } finally {
    await handle.close()
  }
}
