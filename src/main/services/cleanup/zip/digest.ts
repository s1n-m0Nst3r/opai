import { createHash } from 'node:crypto'
import { Transform } from 'node:stream'
import type { TransformCallback } from 'node:stream'
import { Crc32 } from './crc32'

/** 边读边算 SHA-256 与 CRC-32，不保留内容。 */
export class HashCrcTransform extends Transform {
  private readonly hash = createHash('sha256')
  private readonly crc = new Crc32()
  bytes = 0

  constructor(private readonly limitBytes = 0) {
    super()
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.bytes += chunk.length
    if (this.limitBytes && this.bytes > this.limitBytes) {
      callback(Object.assign(new Error('数据超过允许的大小限制。'), { code: 'LIMIT' }))
      return
    }
    this.hash.update(chunk)
    this.crc.update(chunk)
    callback(null, chunk)
  }

  result(): { sha256: string; crc32: number; bytes: number } {
    return { sha256: this.hash.digest('hex'), crc32: this.crc.digest(), bytes: this.bytes }
  }
}
