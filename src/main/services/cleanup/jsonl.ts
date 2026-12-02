import { createReadStream, createWriteStream, mkdirSync, promises as fs } from 'node:fs'
import type { WriteStream } from 'node:fs'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { dirname } from 'node:path'
import { finished } from 'node:stream/promises'

const flushBytes = 64 * 1024

/** 带缓冲的 JSONL 写入器；单条记录有上限，写入遵守背压。 */
export class JsonlWriter {
  private readonly stream: WriteStream
  private pending: string[] = []
  private pendingBytes = 0
  private closed = false

  constructor(
    readonly path: string,
    private readonly maxLineBytes = 64 * 1024
  ) {
    mkdirSync(dirname(path), { recursive: true })
    this.stream = createWriteStream(path, { encoding: 'utf8', highWaterMark: 64 * 1024 })
  }

  async write(record: unknown): Promise<void> {
    const line = `${JSON.stringify(record)}\n`
    if (Buffer.byteLength(line, 'utf8') > this.maxLineBytes)
      throw new Error('单条记录超过允许的大小。')
    this.pending.push(line)
    this.pendingBytes += line.length
    if (this.pendingBytes >= flushBytes) await this.flush()
  }

  private async flush(): Promise<void> {
    if (!this.pending.length) return
    const chunk = this.pending.join('')
    this.pending = []
    this.pendingBytes = 0
    if (!this.stream.write(chunk)) await once(this.stream, 'drain')
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.flush()
    this.stream.end()
    await finished(this.stream)
  }

  async abort(): Promise<void> {
    this.closed = true
    this.stream.destroy()
    await fs.unlink(this.path).catch(() => undefined)
  }
}

/** 流式读取 JSONL；单行超限立即报错，不把文件读入内存。 */
export async function readJsonl<T = unknown>(
  path: string,
  onRecord: (record: T, line: number) => Promise<boolean | void> | boolean | void,
  options: { maxLineBytes?: number; signal?: AbortSignal } = {}
): Promise<number> {
  const maxLine = options.maxLineBytes ?? 64 * 1024
  const stream = createReadStream(path, { highWaterMark: 64 * 1024 })
  let pending: Buffer = Buffer.alloc(0)
  let line = 0
  const handle = async (buffer: Buffer): Promise<boolean> => {
    if (buffer.length > maxLine) throw new Error('索引记录超过允许大小。')
    const text = buffer.toString('utf8')
    const record = JSON.parse(text) as T
    const result = await onRecord(record, line++)
    return result !== false
  }
  try {
    for await (const chunk of stream) {
      if (options.signal?.aborted)
        throw Object.assign(new Error('操作已取消。'), { code: 'CANCELLED' })
      let buffer: Buffer = Buffer.concat([pending, chunk as Buffer])
      let newline = buffer.indexOf(0x0a)
      while (newline >= 0) {
        const lineBuffer = buffer.subarray(0, newline)
        buffer = buffer.subarray(newline + 1)
        if (!(await handle(lineBuffer))) return line
        newline = buffer.indexOf(0x0a)
      }
      if (buffer.length > maxLine) throw new Error('索引记录超过允许大小。')
      pending = buffer
    }
    if (pending.length) await handle(pending)
    return line
  } finally {
    if (options.signal?.aborted) stream.destroy()
  }
}

/** 统计行数、总字节与末尾偏移，不做 JSON 解析。 */
export async function countJsonl(
  path: string,
  options: { signal?: AbortSignal } = {}
): Promise<{ rows: number; size: number }> {
  const stat = await fs.stat(path)
  const stream = createReadStream(path, { highWaterMark: 64 * 1024 })
  let rows = 0
  try {
    for await (const chunk of stream) {
      if (options.signal?.aborted)
        throw Object.assign(new Error('操作已取消。'), { code: 'CANCELLED' })
      const buffer = chunk as Buffer
      for (let index = 0; index < buffer.length; index++) if (buffer[index] === 0x0a) rows++
    }
  } finally {
    if (options.signal?.aborted) stream.destroy()
  }
  if (stat.size > 0 && rows === 0) rows = 1
  return { rows, size: stat.size }
}

/** 跳过前 n 行并读取 limit 行，读取过程为流式。 */
export async function readJsonlSlice<T>(
  path: string,
  skip: number,
  limit: number,
  options: { maxLineBytes?: number } = {}
): Promise<T[]> {
  const rows: T[] = []
  let index = 0
  await readJsonl<T>(
    path,
    (record) => {
      if (index++ < skip) return true
      rows.push(record)
      return rows.length < limit
    },
    options
  )
  return rows
}

export async function readJsonlAll<T>(path: string, maxLineBytes = 64 * 1024): Promise<T[]> {
  const rows: T[] = []
  await readJsonl<T>(
    path,
    (record) => {
      rows.push(record)
    },
    { maxLineBytes }
  )
  return rows
}

/** 逐行异步生成器；内存只保留当前行。 */
export async function* iterateJsonl<T>(
  path: string,
  options: { maxLineBytes?: number; signal?: AbortSignal } = {}
): AsyncGenerator<T> {
  const maxLine = options.maxLineBytes ?? 64 * 1024
  const stream = createReadStream(path, { highWaterMark: 64 * 1024 })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      if (options.signal?.aborted)
        throw Object.assign(new Error('操作已取消。'), { code: 'CANCELLED' })
      if (!line) continue
      if (Buffer.byteLength(line, 'utf8') > maxLine) throw new Error('索引记录超过允许大小。')
      yield JSON.parse(line) as T
    }
  } finally {
    lines.close()
    stream.destroy()
  }
}
