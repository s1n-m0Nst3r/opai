import { promises as fs } from 'node:fs'

export const endSignature = 0x06054b50
export const zip64EndSignature = 0x06064b50
export const zip64LocatorSignature = 0x07064b50
export const centralSignature = 0x02014b50
export const localSignature = 0x04034b50
export const descriptorSignature = 0x08074b50

/** ZIP 字段上限，用于拒绝异常头部而不是按声明分配内存。 */
export const zipFieldLimit = 128 * 1024

export interface ZipDirectoryInfo {
  cdOffset: number
  cdSize: number
  entries: number
  zip64: boolean
  commentLength: number
}

export interface ZipCentralEntry {
  name: string
  flags: number
  method: number
  crc32: number
  compressedSize: number
  uncompressedSize: number
  localOffset: number
  versionNeeded: number
  externalAttributes: number
  dosTime: number
  dosDate: number
  rawExtra: Buffer
}

export interface ZipLocalEntry {
  name: string
  flags: number
  method: number
  dataStart: number
  compressedSize: number
  uncompressedSize: number
  crc32: number
}

function numberFromBigInt(value: bigint, field: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${field} 超出可处理范围。`)
  return Number(value)
}

/** 有界缓冲的顺序文件读取器；只保留一个固定大小的缓冲区。 */
export class ZipFileReader {
  private position = 0
  private end = 0
  private readonly buffer: Buffer

  constructor(
    private readonly handle: fs.FileHandle,
    private readonly fileSize: number,
    start = 0,
    bufferSize = zipFieldLimit
  ) {
    this.buffer = Buffer.allocUnsafe(bufferSize)
    this.position = start
  }

  get offset(): number {
    return this.position
  }

  private async ensure(count: number): Promise<void> {
    if (count > this.buffer.length) throw new Error('ZIP 字段长度超出限制。')
    if (this.end - (this.position - this.bufferStart) >= count) return
    this.bufferStart = this.position
    const remaining = this.fileSize - this.position
    if (remaining <= 0) throw new Error('ZIP 文件意外结束。')
    const length = Math.min(this.buffer.length, remaining)
    const { bytesRead } = await this.handle.read(this.buffer, 0, length, this.position)
    if (!bytesRead) throw new Error('ZIP 文件意外结束。')
    this.end = bytesRead
  }

  private bufferStart = 0

  private get available(): number {
    return this.end - (this.position - this.bufferStart)
  }

  async readExact(count: number): Promise<Buffer> {
    if (count > this.buffer.length) throw new Error('ZIP 字段长度超出限制。')
    await this.ensure(count)
    if (this.available < count) throw new Error('ZIP 文件意外结束。')
    const start = this.position - this.bufferStart
    const result = Buffer.from(this.buffer.subarray(start, start + count))
    this.position += count
    return result
  }

  async skip(count: number): Promise<void> {
    if (count < 0) throw new Error('无效的 ZIP 跳过长度。')
    let remaining = count
    while (remaining > 0) {
      const step = Math.min(remaining, this.buffer.length)
      await this.ensure(step)
      const take = Math.min(step, this.available)
      if (take <= 0) throw new Error('ZIP 文件意外结束。')
      this.position += take
      remaining -= take
    }
  }

  async u16(): Promise<number> {
    const data = await this.readExact(2)
    return data.readUInt16LE(0)
  }

  async u32(): Promise<number> {
    const data = await this.readExact(4)
    return data.readUInt32LE(0)
  }

  async u64(): Promise<number> {
    const data = await this.readExact(8)
    return numberFromBigInt(data.readBigUInt64LE(0), 'ZIP 64 位字段')
  }
}

export function parseExtraFields(extra: Buffer): Map<number, Buffer> {
  const fields = new Map<number, Buffer>()
  let offset = 0
  while (offset + 4 <= extra.length) {
    const id = extra.readUInt16LE(offset)
    const size = extra.readUInt16LE(offset + 2)
    if (offset + 4 + size > extra.length) break
    if (!fields.has(id)) fields.set(id, extra.subarray(offset + 4, offset + 4 + size))
    offset += 4 + size
  }
  return fields
}

function decodeName(raw: Buffer, flags: number): string {
  // Bit 11 表示 UTF-8；旧工具可能写入本地代码页，这里按 UTF-8 兜底并保留替换字符。
  return raw.toString(flags & 0x800 ? 'utf8' : 'utf8')
}

/** 读取 EOCD（必要时读取 ZIP64 记录）；只读取文件尾部有限字节。 */
export async function readDirectoryInfo(
  handle: fs.FileHandle,
  fileSize: number
): Promise<ZipDirectoryInfo> {
  if (fileSize < 22) throw new Error('不是有效的 ZIP 文件。')
  const tailLength = Math.min(fileSize, 22 + 0xffff + 20)
  const tail = Buffer.allocUnsafe(tailLength)
  const { bytesRead } = await handle.read(tail, 0, tailLength, fileSize - tailLength)
  if (bytesRead !== tailLength) throw new Error('无法读取 ZIP 尾部。')
  let index = -1
  for (let position = tailLength - 22; position >= 0; position--) {
    if (tail.readUInt32LE(position) === endSignature) {
      const commentLength = tail.readUInt16LE(position + 20)
      if (position + 22 + commentLength <= tailLength) {
        index = position
        break
      }
      if (index < 0) index = position
    }
  }
  if (index < 0) throw new Error('未找到 ZIP 中央目录。')
  const cdSize32 = tail.readUInt32LE(index + 12)
  const cdOffset32 = tail.readUInt32LE(index + 16)
  const entries16 = tail.readUInt16LE(index + 10)
  const commentLength = tail.readUInt16LE(index + 20)
  const absoluteEocd = fileSize - tailLength + index

  let zip64 = false
  let cdOffset = cdOffset32
  let cdSize = cdSize32
  let entries = entries16
  const locatorOffset = absoluteEocd - 20
  if (locatorOffset >= 0) {
    const locator = Buffer.allocUnsafe(20)
    await handle.read(locator, 0, 20, locatorOffset)
    if (locator.readUInt32LE(0) === zip64LocatorSignature) {
      const recordOffset = numberFromBigInt(locator.readBigUInt64LE(8), 'ZIP64 目录位置')
      if (recordOffset < 0 || recordOffset + 56 > fileSize) throw new Error('ZIP64 目录位置无效。')
      const record = Buffer.allocUnsafe(56)
      await handle.read(record, 0, 56, recordOffset)
      if (record.readUInt32LE(0) !== zip64EndSignature) throw new Error('ZIP64 记录无效。')
      const recordSize = numberFromBigInt(record.readBigUInt64LE(4), 'ZIP64 记录长度')
      const minimum = 44
      if (recordSize < minimum || recordOffset + 12 + recordSize > fileSize)
        throw new Error('ZIP64 记录长度无效。')
      entries = numberFromBigInt(record.readBigUInt64LE(32), 'ZIP 条目数量')
      cdSize = numberFromBigInt(record.readBigUInt64LE(40), 'ZIP 中央目录大小')
      cdOffset = numberFromBigInt(record.readBigUInt64LE(48), 'ZIP 中央目录位置')
      zip64 = true
    }
  }
  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > fileSize)
    throw new Error('ZIP 中央目录位置超出文件范围。')
  return { cdOffset, cdSize, entries, zip64, commentLength }
}

/** 流式遍历中央目录；每次只持有一个条目对象。 */
export async function* iterateCentralDirectory(
  handle: fs.FileHandle,
  fileSize: number,
  info: ZipDirectoryInfo
): AsyncGenerator<ZipCentralEntry> {
  const reader = new ZipFileReader(handle, fileSize, info.cdOffset)
  const end = info.cdOffset + info.cdSize
  let count = 0
  while (reader.offset + 46 <= end) {
    const signature = await reader.u32()
    if (signature !== centralSignature) throw new Error('ZIP 中央目录记录损坏。')
    await reader.u16() // version made by
    const versionNeeded = await reader.u16()
    const flags = await reader.u16()
    const method = await reader.u16()
    const dosTime = await reader.u16()
    const dosDate = await reader.u16()
    const crc = await reader.u32()
    const compressed32 = await reader.u32()
    const uncompressed32 = await reader.u32()
    const nameLength = await reader.u16()
    const extraLength = await reader.u16()
    const commentLength = await reader.u16()
    await reader.u16() // disk start
    await reader.u16() // internal attributes
    const externalAttributes = await reader.u32()
    const localOffset32 = await reader.u32()
    if (nameLength > zipFieldLimit || extraLength > zipFieldLimit || commentLength > zipFieldLimit)
      throw new Error('ZIP 条目字段超出限制。')
    const name = decodeName(await reader.readExact(nameLength), flags)
    const rawExtra = extraLength ? await reader.readExact(extraLength) : Buffer.alloc(0)
    if (commentLength) await reader.skip(commentLength)
    let compressedSize = compressed32
    let uncompressedSize = uncompressed32
    let localOffset = localOffset32
    if (
      compressed32 === 0xffffffff ||
      uncompressed32 === 0xffffffff ||
      localOffset32 === 0xffffffff
    ) {
      const zip64Extra = parseExtraFields(rawExtra).get(0x0001)
      if (!zip64Extra) throw new Error('ZIP64 条目缺少扩展字段。')
      let offset = 0
      if (uncompressed32 === 0xffffffff) {
        if (offset + 8 > zip64Extra.length) throw new Error('ZIP64 扩展字段损坏。')
        uncompressedSize = numberFromBigInt(zip64Extra.readBigUInt64LE(offset), '条目大小')
        offset += 8
      }
      if (compressed32 === 0xffffffff) {
        if (offset + 8 > zip64Extra.length) throw new Error('ZIP64 扩展字段损坏。')
        compressedSize = numberFromBigInt(zip64Extra.readBigUInt64LE(offset), '条目大小')
        offset += 8
      }
      if (localOffset32 === 0xffffffff) {
        if (offset + 8 > zip64Extra.length) throw new Error('ZIP64 扩展字段损坏。')
        localOffset = numberFromBigInt(zip64Extra.readBigUInt64LE(offset), '条目位置')
        offset += 8
      }
    }
    yield {
      name,
      flags,
      method,
      crc32: crc,
      compressedSize,
      uncompressedSize,
      localOffset,
      versionNeeded,
      externalAttributes,
      dosTime,
      dosDate,
      rawExtra
    }
    count++
  }
  if (count !== info.entries) throw new Error('ZIP 条目数量与目录记录不一致。')
}

/** 读取本地文件头并定位数据起点。 */
export async function readLocalEntry(
  handle: fs.FileHandle,
  fileSize: number,
  entry: ZipCentralEntry
): Promise<ZipLocalEntry> {
  if (entry.localOffset + 30 > fileSize) throw new Error('ZIP 条目位置无效。')
  const reader = new ZipFileReader(handle, fileSize, entry.localOffset, 64 * 1024)
  if ((await reader.u32()) !== localSignature) throw new Error('ZIP 本地文件头损坏。')
  await reader.u16()
  const flags = await reader.u16()
  const method = await reader.u16()
  await reader.u16()
  await reader.u16()
  const crc = await reader.u32()
  const compressed32 = await reader.u32()
  const uncompressed32 = await reader.u32()
  const nameLength = await reader.u16()
  const extraLength = await reader.u16()
  if (nameLength > zipFieldLimit || extraLength > zipFieldLimit)
    throw new Error('ZIP 本地条目字段超出限制。')
  const name = decodeName(await reader.readExact(nameLength), flags)
  await reader.skip(extraLength)
  const dataStart = entry.localOffset + 30 + nameLength + extraLength
  if (dataStart + entry.compressedSize > fileSize) throw new Error('ZIP 条目数据超出文件范围。')
  return {
    name,
    flags,
    method,
    dataStart,
    compressedSize: entry.compressedSize || compressed32,
    uncompressedSize: entry.uncompressedSize || uncompressed32,
    crc32: entry.crc32 || crc
  }
}

export function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear())
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  }
}
