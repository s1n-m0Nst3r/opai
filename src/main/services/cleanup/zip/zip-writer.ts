import { createReadStream, promises as fs } from 'node:fs'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createDeflateRaw } from 'node:zlib'
import { HashCrcTransform } from './digest'
import {
  centralSignature,
  descriptorSignature,
  dosDateTime,
  endSignature,
  iterateCentralDirectory,
  localSignature,
  readDirectoryInfo,
  zip64EndSignature,
  zip64LocatorSignature
} from './zip-directory'

const chunkSize = 64 * 1024
const max32 = 0xffffffff

export interface ZipEntryInput {
  name: string
  sourcePath: string
  size: number
  mtime: Date
  compress?: boolean
}

export interface ZipEntryResult {
  name: string
  crc32: number
  sha256: string
  size: number
  compressedSize: number
  localOffset: number
  dataStart: number
  method: number
}

export interface ZipWriteResult {
  entries: number
  size: number
  cdOffset: number
  cdSize: number
}

class DigestTransform extends HashCrcTransform {}

/** 顺序写入的固定缓冲文件写入器，支持背压与测试用限速/故障注入。 */
export class FileSink {
  private position = 0
  private written = 0
  private readonly failAfter: number
  private readonly throttleBytesPerSecond: number

  constructor(private readonly handle: fs.FileHandle) {
    const failAfter = Number(process.env.OPAI_TEST_FAIL_WRITE_AFTER ?? '')
    this.failAfter = Number.isFinite(failAfter) && failAfter > 0 ? failAfter : 0
    const throttle = Number(process.env.OPAI_TEST_SLOW_WRITE_BPS ?? '')
    this.throttleBytesPerSecond = Number.isFinite(throttle) && throttle > 0 ? throttle : 0
  }

  get offset(): number {
    return this.position
  }

  async write(buffer: Buffer): Promise<void> {
    if (this.failAfter && this.written + buffer.length > this.failAfter)
      throw Object.assign(new Error('磁盘写入失败或空间不足。'), { code: 'ENOSPC' })
    let offset = 0
    while (offset < buffer.length) {
      const length = buffer.length - offset
      const { bytesWritten } = await this.handle.write(
        buffer,
        offset,
        length,
        this.position + offset
      )
      if (!bytesWritten) throw new Error('写入 ZIP 临时文件失败。')
      offset += bytesWritten
    }
    this.written += buffer.length
    this.position += buffer.length
    if (this.throttleBytesPerSecond > 0) {
      const delay = Math.ceil((buffer.length / this.throttleBytesPerSecond) * 1000)
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }

  writable(): Writable {
    return new Writable({
      highWaterMark: chunkSize,
      write: (chunk: Buffer, _encoding, callback) => {
        this.write(chunk).then(
          () => callback(),
          (error) => callback(error)
        )
      }
    })
  }

  async close(): Promise<void> {
    await this.handle.sync()
    await this.handle.close()
  }

  /** 丢弃本次条目已写入的部分数据，保持 ZIP 结构可继续追加。 */
  async truncate(offset: number): Promise<void> {
    await this.handle.truncate(offset)
    this.position = offset
    this.written = offset
  }
}

function zip64Extra(values: {
  uncompressed?: number
  compressed?: number
  offset?: number
}): Buffer {
  const fields: Buffer[] = []
  if (values.uncompressed !== undefined) {
    const field = Buffer.allocUnsafe(8)
    field.writeBigUInt64LE(BigInt(values.uncompressed))
    fields.push(field)
  }
  if (values.compressed !== undefined) {
    const field = Buffer.allocUnsafe(8)
    field.writeBigUInt64LE(BigInt(values.compressed))
    fields.push(field)
  }
  if (values.offset !== undefined) {
    const field = Buffer.allocUnsafe(8)
    field.writeBigUInt64LE(BigInt(values.offset))
    fields.push(field)
  }
  const body = Buffer.concat(fields)
  const header = Buffer.allocUnsafe(4)
  header.writeUInt16LE(0x0001, 0)
  header.writeUInt16LE(body.length, 2)
  return Buffer.concat([header, body])
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw Object.assign(new Error('操作已取消。'), { code: 'CANCELLED' })
}

/**
 * 流式 ZIP64 写入器。
 * 追加模式先把原 ZIP 的数据区复制到临时文件，保持原条目偏移不变，再写新条目和目录。
 */
export class ZipWriter {
  private entries = 0
  private baseEntries = 0
  private baseZip64 = false
  private cdHandle: fs.FileHandle | null = null
  private readonly cdPath: string
  private readonly tempPath: string
  private readonly sink: FileSink
  private finished = false

  private constructor(tempPath: string, cdPath: string, sink: FileSink, cdHandle: fs.FileHandle) {
    this.tempPath = tempPath
    this.cdPath = cdPath
    this.sink = sink
    this.cdHandle = cdHandle
  }

  static async create(tempPath: string, baseZip?: string | null): Promise<ZipWriter> {
    const handle = await fs.open(tempPath, 'w')
    const cdPath = `${tempPath}.cd`
    const cdHandle = await fs.open(cdPath, 'w')
    const writer = new ZipWriter(tempPath, cdPath, new FileSink(handle), cdHandle)
    if (baseZip) {
      const base = await fs.open(baseZip, 'r')
      try {
        const stat = await base.stat()
        const info = await readDirectoryInfo(base, stat.size)
        if (info.cdOffset > 0) {
          // 只复制数据区，原条目的本地文件头偏移保持不变。
          await pipeline(
            createReadStream(baseZip, { start: 0, end: info.cdOffset - 1 }),
            writer.sink.writable()
          )
        }
        // 原中央目录原样复制，最后与新条目目录拼接。
        const stream = createReadStream(baseZip, {
          start: info.cdOffset,
          end: info.cdOffset + info.cdSize - 1,
          highWaterMark: chunkSize
        })
        for await (const chunk of stream) await writer.writeCd(chunk as Buffer)
        writer.baseEntries = info.entries
        writer.baseZip64 = info.zip64
      } finally {
        await base.close().catch(() => undefined)
      }
    }
    return writer
  }

  get appendedEntries(): number {
    return this.entries
  }

  async addFile(input: ZipEntryInput, signal?: AbortSignal): Promise<ZipEntryResult> {
    if (this.finished) throw new Error('ZIP 已关闭。')
    throwIfAborted(signal)
    const name = input.name.replace(/\\/g, '/')
    const nameBuffer = Buffer.from(name, 'utf8')
    if (nameBuffer.length > 0xffff) throw new Error('ZIP 条目名称过长。')
    const localOffset = this.sink.offset
    const sizeZip64 = input.size >= max32 - 1
    const offsetZip64 = localOffset >= max32 - 1
    const zip64 = sizeZip64 || offsetZip64
    const method = input.compress === false ? 0 : 8
    const versionNeeded = zip64 ? 45 : 20
    const flags = 0x0800 | 0x0008
    const stamp = dosDateTime(input.mtime)
    const localExtra = sizeZip64 ? zip64Extra({ uncompressed: 0, compressed: 0 }) : Buffer.alloc(0)
    const local = Buffer.allocUnsafe(30)
    local.writeUInt32LE(localSignature, 0)
    local.writeUInt16LE(versionNeeded, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(stamp.time, 10)
    local.writeUInt16LE(stamp.date, 12)
    local.writeUInt32LE(0, 14)
    local.writeUInt32LE(sizeZip64 ? max32 : 0, 18)
    local.writeUInt32LE(sizeZip64 ? max32 : 0, 22)
    local.writeUInt16LE(nameBuffer.length, 26)
    local.writeUInt16LE(localExtra.length, 28)
    await this.sink.write(Buffer.concat([local, nameBuffer, localExtra]))

    const digest = new DigestTransform()
    const dataStart = this.sink.offset
    const writeSink = this.sink.writable()
    const source = createReadStream(input.sourcePath, { highWaterMark: chunkSize })
    const abort = (): void => {
      source.destroy(new Error('操作已取消。'))
      writeSink.destroy(new Error('操作已取消。'))
    }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (method === 8) {
        const deflate = createDeflateRaw({ level: 6, chunkSize })
        await pipeline(source, digest, deflate, writeSink)
      } else {
        await pipeline(source, digest, writeSink)
      }
    } catch (error) {
      source.destroy()
      writeSink.destroy()
      await this.sink.truncate(localOffset)
      throw error
    } finally {
      signal?.removeEventListener('abort', abort)
    }
    throwIfAborted(signal)
    const compressedSize = this.sink.offset - dataStart
    const { sha256, crc32 } = digest.result()
    if (digest.bytes !== input.size)
      throw Object.assign(new Error('文件在备份过程中发生变化，已停止写入。'), {
        code: 'CONFLICT'
      })

    const descriptor = Buffer.allocUnsafe(sizeZip64 ? 24 : 16)
    descriptor.writeUInt32LE(descriptorSignature, 0)
    descriptor.writeUInt32LE(crc32, 4)
    if (sizeZip64) {
      descriptor.writeBigUInt64LE(BigInt(compressedSize), 8)
      descriptor.writeBigUInt64LE(BigInt(digest.bytes), 16)
    } else {
      descriptor.writeUInt32LE(compressedSize, 8)
      descriptor.writeUInt32LE(digest.bytes, 12)
    }
    await this.sink.write(descriptor)

    const cdExtraValues: { uncompressed?: number; compressed?: number; offset?: number } = {}
    if (sizeZip64) {
      cdExtraValues.uncompressed = digest.bytes
      cdExtraValues.compressed = compressedSize
    }
    if (offsetZip64) cdExtraValues.offset = localOffset
    const cdExtra = zip64 ? zip64Extra(cdExtraValues) : Buffer.alloc(0)
    const cd = Buffer.allocUnsafe(46)
    cd.writeUInt32LE(centralSignature, 0)
    cd.writeUInt16LE(zip64 ? 45 : 20, 4)
    cd.writeUInt16LE(versionNeeded, 6)
    cd.writeUInt16LE(flags, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt16LE(stamp.time, 12)
    cd.writeUInt16LE(stamp.date, 14)
    cd.writeUInt32LE(crc32, 16)
    cd.writeUInt32LE(sizeZip64 ? max32 : compressedSize, 20)
    cd.writeUInt32LE(sizeZip64 ? max32 : digest.bytes, 24)
    cd.writeUInt16LE(nameBuffer.length, 28)
    cd.writeUInt16LE(cdExtra.length, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(offsetZip64 ? max32 : localOffset, 42)
    await this.writeCd(Buffer.concat([cd, nameBuffer, cdExtra]))
    this.entries++
    return {
      name,
      crc32,
      sha256,
      size: digest.bytes,
      compressedSize,
      localOffset,
      dataStart,
      method
    }
  }

  private async writeCd(buffer: Buffer): Promise<void> {
    if (!this.cdHandle) throw new Error('ZIP 目录已关闭。')
    let offset = 0
    while (offset < buffer.length) {
      const { bytesWritten } = await this.cdHandle.write(
        buffer,
        offset,
        buffer.length - offset,
        null
      )
      if (!bytesWritten) throw new Error('写入 ZIP 目录失败。')
      offset += bytesWritten
    }
  }

  async finish(): Promise<ZipWriteResult> {
    if (this.finished) throw new Error('ZIP 已关闭。')
    this.finished = true
    if (!this.cdHandle) throw new Error('ZIP 目录已关闭。')
    const cdHandle = this.cdHandle
    this.cdHandle = null
    await cdHandle.sync()
    await cdHandle.close()
    const cdOffset = this.sink.offset
    await pipeline(
      createReadStream(this.cdPath, { highWaterMark: chunkSize }),
      this.sink.writable()
    )
    const cdSize = this.sink.offset - cdOffset
    const total = this.baseEntries + this.entries
    const needsZip64 =
      this.baseZip64 || total > 0xffff || cdOffset >= max32 - 1 || cdSize >= max32 - 1

    if (needsZip64) {
      const record = Buffer.allocUnsafe(56)
      record.writeUInt32LE(zip64EndSignature, 0)
      record.writeBigUInt64LE(44n, 4)
      record.writeUInt16LE(45, 12)
      record.writeUInt16LE(45, 14)
      record.writeUInt32LE(0, 16)
      record.writeUInt32LE(0, 20)
      record.writeBigUInt64LE(BigInt(total), 24)
      record.writeBigUInt64LE(BigInt(total), 32)
      record.writeBigUInt64LE(BigInt(cdSize), 40)
      record.writeBigUInt64LE(BigInt(cdOffset), 48)
      const recordOffset = this.sink.offset
      await this.sink.write(record)
      const locator = Buffer.allocUnsafe(20)
      locator.writeUInt32LE(zip64LocatorSignature, 0)
      locator.writeUInt32LE(0, 4)
      locator.writeBigUInt64LE(BigInt(recordOffset), 8)
      locator.writeUInt32LE(1, 16)
      await this.sink.write(locator)
    }
    const eocd = Buffer.allocUnsafe(22)
    eocd.writeUInt32LE(endSignature, 0)
    eocd.writeUInt16LE(0, 4)
    eocd.writeUInt16LE(0, 6)
    eocd.writeUInt16LE(Math.min(total, 0xffff), 8)
    eocd.writeUInt16LE(Math.min(total, 0xffff), 10)
    eocd.writeUInt32LE(needsZip64 ? max32 : cdSize, 12)
    eocd.writeUInt32LE(needsZip64 ? max32 : cdOffset, 16)
    eocd.writeUInt16LE(0, 20)
    await this.sink.write(eocd)
    const size = this.sink.offset
    await this.sink.close()
    await fs.unlink(this.cdPath).catch(() => undefined)
    return { entries: total, size, cdOffset, cdSize }
  }

  async abort(): Promise<void> {
    this.finished = true
    await this.cdHandle?.close().catch(() => undefined)
    this.cdHandle = null
    await this.sink.close().catch(() => undefined)
    await fs.unlink(this.cdPath).catch(() => undefined)
    await fs.unlink(this.tempPath).catch(() => undefined)
  }
}

/** 读取旧 ZIP 的条目数量，用于追加前的范围校验。 */
export async function countZipEntries(zipPath: string): Promise<number> {
  const handle = await fs.open(zipPath, 'r')
  try {
    const stat = await handle.stat()
    const info = await readDirectoryInfo(handle, stat.size)
    return info.entries
  } finally {
    await handle.close()
  }
}

/** 流式遍历 ZIP 中央目录（不加载条目内容）。 */
export async function walkZip(
  zipPath: string,
  visit: (entry: {
    name: string
    compressedSize: number
    uncompressedSize: number
    crc32: number
    method: number
  }) => Promise<void> | void
): Promise<void> {
  const handle = await fs.open(zipPath, 'r')
  try {
    const stat = await handle.stat()
    const info = await readDirectoryInfo(handle, stat.size)
    for await (const entry of iterateCentralDirectory(handle, stat.size, info)) {
      await visit(entry)
    }
  } finally {
    await handle.close()
  }
}
