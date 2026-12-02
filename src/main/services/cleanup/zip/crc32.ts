const table = ((): Uint32Array => {
  const values = new Uint32Array(256)
  for (let index = 0; index < 256; index++) {
    let value = index
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    values[index] = value >>> 0
  }
  return values
})()

/** 增量 CRC-32（ZIP 使用 IEEE 802.3 多项式）。 */
export class Crc32 {
  private value = 0xffffffff

  update(chunk: Uint8Array): void {
    let value = this.value
    for (let index = 0; index < chunk.length; index++) {
      value = table[(value ^ chunk[index]) & 0xff] ^ (value >>> 8)
    }
    this.value = value
  }

  digest(): number {
    return (this.value ^ 0xffffffff) >>> 0
  }
}

export function crc32(buffer: Uint8Array): number {
  const crc = new Crc32()
  crc.update(buffer)
  return crc.digest()
}
