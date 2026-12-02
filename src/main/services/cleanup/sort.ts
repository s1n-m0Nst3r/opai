import { createReadStream, createWriteStream, promises as fs } from 'node:fs'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { finished } from 'node:stream/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { WriteStream } from 'node:fs'

interface RunLine {
  k: string | number
  l: string
}

function compareKey(left: string | number, right: string | number): number {
  if (typeof left === 'number' && typeof right === 'number') return left - right
  const a = String(left)
  const b = String(right)
  return a < b ? -1 : a > b ? 1 : 0
}

async function writeRun(path: string, rows: RunLine[]): Promise<void> {
  const stream = createWriteStream(path, { encoding: 'utf8', highWaterMark: 64 * 1024 })
  let pending = ''
  for (const row of rows) {
    pending += `${JSON.stringify(row)}\n`
    if (pending.length >= 64 * 1024) {
      if (!stream.write(pending)) await once(stream, 'drain')
      pending = ''
    }
  }
  if (pending) stream.write(pending)
  stream.end()
  await finished(stream)
}

async function readRun(path: string): Promise<AsyncIterable<string>> {
  const stream = createReadStream(path, { encoding: 'utf8', highWaterMark: 64 * 1024 })
  return createInterface({ input: stream, crlfDelay: Infinity })
}

async function mergeRuns(
  runs: string[],
  output: string,
  signal?: AbortSignal,
  direction: 'asc' | 'desc' = 'asc',
  onRow?: (line: string) => void
): Promise<void> {
  const cursors = await Promise.all(
    runs.map(async (path) => {
      const iterator = (await readRun(path))[Symbol.asyncIterator]()
      const first = await iterator.next()
      return { iterator, head: first.done ? null : (first.value as string) }
    })
  )
  const stream: WriteStream = createWriteStream(output, {
    encoding: 'utf8',
    highWaterMark: 64 * 1024
  })
  let pending = ''
  try {
    while (true) {
      if (signal?.aborted) throw Object.assign(new Error('操作已取消。'), { code: 'CANCELLED' })
      let selected = -1
      let selectedRow: RunLine | null = null
      for (let index = 0; index < cursors.length; index++) {
        const cursor = cursors[index]
        if (cursor.head === null) continue
        const row = JSON.parse(cursor.head) as RunLine
        const comparison = selectedRow ? compareKey(row.k, selectedRow.k) : -1
        if (!selectedRow || (direction === 'desc' ? comparison > 0 : comparison < 0)) {
          selected = index
          selectedRow = row
        }
      }
      if (!selectedRow || selected < 0) break
      pending += `${selectedRow.l}\n`
      onRow?.(selectedRow.l)
      if (pending.length >= 64 * 1024) {
        if (!stream.write(pending)) await once(stream, 'drain')
        pending = ''
      }
      const next = await cursors[selected].iterator.next()
      cursors[selected].head = next.done ? null : (next.value as string)
    }
    if (pending) stream.write(pending)
    stream.end()
    await finished(stream)
  } catch (error) {
    stream.destroy()
    await finished(stream).catch(() => undefined)
    throw error
  }
}

export interface SortJsonlOptions<T> {
  input: string
  output: string
  workDirectory: string
  select: (record: T) => boolean
  key: (record: T) => string | number
  weight?: (record: T) => number
  direction?: 'asc' | 'desc'
  maxRows?: number
  maxLineBytes?: number
  signal?: AbortSignal
}

/**
 * 外部归并排序：分批读入、排序并写磁盘 run，再按打开文件上限多路归并。
 * 内存只与单批行数和归并路数有关，与总行数无关。
 */
export async function sortJsonl<T>(options: SortJsonlOptions<T>): Promise<{
  rows: number
  weight: number
}> {
  const maxRows = options.maxRows ?? 8192
  const maxLineBytes = options.maxLineBytes ?? 64 * 1024
  const maxOpenRuns = 16
  const direction = options.direction ?? 'asc'
  const compare = (a: RunLine, b: RunLine): number => {
    const value = compareKey(a.k, b.k)
    return direction === 'desc' ? -value : value
  }
  const runPaths: string[] = []
  let buffer: RunLine[] = []
  let rows = 0
  let weight = 0

  const input = createReadStream(options.input, { encoding: 'utf8', highWaterMark: 64 * 1024 })
  const lines = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      if (options.signal?.aborted)
        throw Object.assign(new Error('操作已取消。'), { code: 'CANCELLED' })
      if (!line) continue
      if (Buffer.byteLength(line, 'utf8') > maxLineBytes) throw new Error('索引记录超过允许大小。')
      const record = JSON.parse(line) as T
      if (!options.select(record)) continue
      buffer.push({ k: options.key(record), l: line })
      if (options.weight) weight += options.weight(record)
      if (buffer.length >= maxRows) {
        buffer.sort(compare)
        const path = join(options.workDirectory, `run-${randomUUID()}.jsonl`)
        await writeRun(path, buffer)
        runPaths.push(path)
        buffer = []
      }
    }
    if (buffer.length) {
      buffer.sort(compare)
      const path = join(options.workDirectory, `run-${randomUUID()}.jsonl`)
      await writeRun(path, buffer)
      runPaths.push(path)
      buffer = []
    }
  } finally {
    lines.close()
    input.destroy()
  }

  if (!runPaths.length) {
    await fs.writeFile(options.output, '')
    return { rows: 0, weight: 0 }
  }

  let current = runPaths
  while (current.length > maxOpenRuns) {
    const next: string[] = []
    for (let index = 0; index < current.length; index += maxOpenRuns) {
      const group = current.slice(index, index + maxOpenRuns)
      if (group.length === 1) {
        next.push(group[0])
        continue
      }
      const path = join(options.workDirectory, `merge-${randomUUID()}.jsonl`)
      await mergeRuns(group, path, options.signal, direction)
      await Promise.all(group.map((item) => fs.unlink(item)))
      next.push(path)
    }
    current = next
  }

  await mergeRuns(current, options.output, options.signal, direction)
  await Promise.all(current.map((item) => fs.unlink(item)))

  rows = await countRows(options.output)
  return { rows, weight }
}

async function countRows(path: string): Promise<number> {
  const stream = createReadStream(path, { highWaterMark: 64 * 1024 })
  let rows = 0
  for await (const chunk of stream) {
    const buffer = chunk as Buffer
    for (let index = 0; index < buffer.length; index++) if (buffer[index] === 0x0a) rows++
  }
  const stat = await fs.stat(path)
  if (stat.size > 0 && rows === 0) rows = 1
  return rows
}
