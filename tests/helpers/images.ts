import { deflateSync } from 'node:zlib'
import { crc32 } from '@/lib/branding/image'

// W-1 tests: synthetic pictures built byte by byte (no image library, no file on disk): PNG, baseline JPEG, BMP, with the extra parts a
// test needs (metadata, animation, trailing data). Made-up content only.

export function pngChunk(type: string, data: Buffer = Buffer.alloc(0)): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}

/** An RGB PNG; `seed` changes the pixels (so two pictures get different hashes); `before` chunks go before IDAT. */
export function png(width: number, height: number, o: { seed?: number; before?: Buffer[]; rawSize?: number; interlace?: boolean } = {}): Buffer {
  const row = 1 + width * 3
  const raw = Buffer.alloc(o.rawSize ?? height * row)
  for (let i = 0; i < raw.length; i++) raw[i] = i % row === 0 ? 0 : (i * 7 + (o.seed ?? 1)) & 0xff
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  ihdr[12] = o.interlace ? 1 : 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), ...(o.before ?? []),
    pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND'),
  ])
}

const seg = (marker: number, body: Buffer) => {
  const h = Buffer.alloc(4)
  h[0] = 0xff
  h[1] = marker
  h.writeUInt16BE(body.length + 2, 2)
  return Buffer.concat([h, body])
}

/** A structurally valid baseline JPEG (the entropy data is filler: the server reads the structure, not the pixels). */
export function jpeg(width: number, height: number, o: { exif?: boolean; comment?: string; secondFrame?: boolean; trailing?: Buffer; seed?: number } = {}): Buffer {
  const sof = Buffer.from([8, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 1, 0x22, 0, 2, 0x11, 0, 3, 0x11, 0])
  const dqt = Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 1)])
  const dht = Buffer.concat([Buffer.from([0]), Buffer.from([1, ...Array(15).fill(0)]), Buffer.from([0])])
  const sos = Buffer.from([3, 1, 0, 2, 0, 3, 0, 0, 63, 0])
  const entropy = Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56, (o.seed ?? 7) & 0xff, 0xff, 0xd0, 0x78, 0x9a])
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
    ...(o.exif ? [seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), Buffer.from('MM\0*GPS-LATITUDE-12.97', 'latin1')]))] : []),
    ...(o.comment ? [seg(0xfe, Buffer.from(o.comment, 'latin1'))] : []),
    seg(0xdb, dqt), seg(0xc0, sof), ...(o.secondFrame ? [seg(0xc0, sof)] : []), seg(0xc4, dht), seg(0xda, sos), entropy,
    Buffer.from([0xff, 0xd9]), ...(o.trailing ? [o.trailing] : []),
  ])
}

/** A 24-bit uncompressed BMP (BITMAPINFOHEADER). */
export function bmp(width: number, height: number, o: { compression?: number; trailing?: Buffer } = {}): Buffer {
  const row = Math.floor((24 * width + 31) / 32) * 4
  const pixels = Buffer.alloc(row * height, 0x40)
  const h = Buffer.alloc(54)
  h.write('BM', 0, 'latin1')
  const total = 54 + pixels.length + (o.trailing?.length ?? 0)
  h.writeUInt32LE(total, 2)
  h.writeUInt32LE(54, 10)
  h.writeUInt32LE(40, 14)
  h.writeInt32LE(width, 18)
  h.writeInt32LE(height, 22)
  h.writeUInt16LE(1, 26)
  h.writeUInt16LE(24, 28)
  h.writeUInt32LE(o.compression ?? 0, 30)
  h.writeUInt32LE(pixels.length, 34)
  return Buffer.concat([h, pixels, ...(o.trailing ? [o.trailing] : [])])
}
