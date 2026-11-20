import { createHash } from 'node:crypto'
import { createInflate } from 'node:zlib'

// W-1 brief item 2: an uploaded wallpaper image is checked on the server before anything is stored. No image library: the three
// accepted formats are parsed here, byte by byte.
//   - PNG, JPEG (baseline or progressive) or BMP (uncompressed or bit-fields), recognised by their CONTENT; the file name's extension
//     must agree. Anything else is refused: GIF, WebP, SVG, TIFF, HEIC, a .scr (an executable package, never uploadable here: the
//     signing authority arrives with F-1), an animated PNG.
//   - At most 10 MB; 320 x 240 to 16384 x 16384 pixels and at most 40 megapixels.
//   - The dimensions are read from the header AND the picture data is checked against them: a PNG's compressed data is inflated (as a
//     stream, counting bytes) and must be exactly the size its header promises; a JPEG must have one frame and run to its end marker;
//     a BMP's pixel array must fit its header exactly.
//   - Trailing data (a ZIP, a second image after the image's end), known web-page, script or PDF markers anywhere, and a BMP gap between
//     its header and its pixels are refused. (Pixel data itself can carry any bytes: the real protection is that pictures are served
//     only as image/* with nosniff and a sandbox, or as octet-stream to the agents. Fix round 1, review M-1.)
//   - Only what Windows decodes: baseline / extended / progressive JPEG (SOF0-2) and palette PNGs with their palette (review M-2).
//   - Metadata is removed, never kept: PNG text, EXIF, time and colour-profile chunks; JPEG APP1 (EXIF, XMP), APP2 (ICC, MPF), APP13
//     (IPTC), comments and any other application segment except Adobe's colour-transform marker. What was removed is recorded.
// The SHA-256 is that of the cleaned bytes (what is stored and what the PCs verify).

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const MIN_WIDTH = 320
export const MIN_HEIGHT = 240
export const MAX_SIDE = 16384
export const MAX_PIXELS = 40_000_000
export type ImageFormat = 'png' | 'jpg' | 'bmp'
export type ImageCheck =
  | { ok: true; format: ImageFormat; width: number; height: number; bytes: Buffer; sha256: string; removed: string[] }
  | { ok: false; error: string }

const no = (error: string): ImageCheck => ({ ok: false, error })
const EXT: Record<string, ImageFormat> = { png: 'png', jpg: 'jpg', jpeg: 'jpg', bmp: 'bmp' }
const FORMAT_NAME: Record<ImageFormat, string> = { png: 'PNG', jpg: 'JPEG', bmp: 'BMP' }

/** Text that never belongs in a picture: a file that is also a web page, a script or a PDF. */
const FOREIGN = ['<script', '<?php', '<html', '<iframe', '<svg', '<!doctype', '%pdf-', '<body', 'javascript:']

function foreignText(buf: Buffer): string | null {
  // Case-insensitive search over the bytes as latin1 (one byte = one character).
  const text = buf.toString('latin1').toLowerCase()
  for (const f of FOREIGN) if (text.includes(f)) return f
  return null
}

export function sniff(buf: Buffer): ImageFormat | 'gif' | 'webp' | 'svg' | 'tiff' | 'exe' | 'zip' | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg'
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp'
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return 'gif'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp'
  if (buf.length >= 4 && (buf.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0])) || buf.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0, 0x2a])))) return 'tiff'
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return 'exe'
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 3 && buf[3] === 4) return 'zip'
  if (/^\s*(<\?xml|<svg)/i.test(buf.subarray(0, 256).toString('latin1'))) return 'svg'
  return null
}

function dimensionsProblem(width: number, height: number): string | null {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) return 'The image has no valid size.'
  if (width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) {
    return `The image is ${width} x ${height} pixels: at most ${MAX_SIDE} pixels a side and 40 megapixels.`
  }
  if (width < MIN_WIDTH || height < MIN_HEIGHT) return `The image is ${width} x ${height} pixels: a wallpaper needs at least ${MIN_WIDTH} x ${MIN_HEIGHT}.`
  return null
}

// ── PNG ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
export function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** Chunks a picture needs or that only describe colour: kept. Every other ancillary chunk is metadata: removed. */
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'sBIT', 'bKGD', 'pHYs'])
const PNG_ANIMATION = new Set(['acTL', 'fcTL', 'fdAT'])
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const DEPTHS: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }

/** The exact size of the inflated picture data (one filter byte per row; seven passes when interlaced). */
export function pngRawSize(width: number, height: number, bitsPerPixel: number, interlaced: boolean): number {
  const row = (w: number) => (w === 0 ? 0 : 1 + Math.ceil((w * bitsPerPixel) / 8))
  if (!interlaced) return height * row(width)
  const passes = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
  let total = 0
  for (const [x0, y0, dx, dy] of passes) {
    const w = Math.ceil((width - x0) / dx)
    const h = Math.ceil((height - y0) / dy)
    if (w > 0 && h > 0) total += h * row(w)
  }
  return total
}

/** Inflates as a stream and counts (never holds the whole picture): the inflated size, or null when the data is broken or too large. */
function inflatedSize(data: Buffer, limit: number): Promise<number | null> {
  return new Promise((resolve) => {
    const z = createInflate()
    let size = 0
    let done = false
    const finish = (v: number | null) => {
      if (done) return
      done = true
      z.destroy()
      resolve(v)
    }
    z.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) finish(null)
    })
    z.on('end', () => finish(size))
    z.on('error', () => finish(null))
    z.end(data)
  })
}

async function checkPng(buf: Buffer): Promise<ImageCheck> {
  let at = 8
  const keep: Buffer[] = [buf.subarray(0, 8)]
  const removed = new Set<string>()
  const idat: Buffer[] = []
  let ihdr: { width: number; height: number; depth: number; color: number; interlace: number } | null = null
  let ended = false
  let idatClosed = false
  let first = true
  let palette = false
  while (at < buf.length) {
    if (at + 12 > buf.length) return no('The PNG file is cut off.')
    const len = buf.readUInt32BE(at)
    const type = buf.subarray(at + 4, at + 8).toString('latin1')
    if (!/^[A-Za-z]{4}$/.test(type) || len > buf.length - at - 12) return no('The PNG file is damaged.')
    const data = buf.subarray(at + 8, at + 8 + len)
    const crc = buf.readUInt32BE(at + 8 + len)
    if (crc32(buf.subarray(at + 4, at + 8 + len)) !== crc) return no('The PNG file is damaged (a checksum does not match).')
    const whole = buf.subarray(at, at + 12 + len)
    at += 12 + len
    if (first && type !== 'IHDR') return no('The PNG file does not start with its header.')
    first = false
    if (PNG_ANIMATION.has(type)) return no('Animated images are not accepted: upload a still picture.')
    if (type === 'IHDR') {
      if (ihdr || len !== 13) return no('The PNG header is not valid.')
      ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], color: data[9], interlace: data[12] }
      if (!(ihdr.color in CHANNELS) || !DEPTHS[ihdr.color].includes(ihdr.depth) || data[10] !== 0 || data[11] !== 0 || ihdr.interlace > 1) {
        return no('The PNG header is not valid.')
      }
    } else if (type === 'IDAT') {
      if (idatClosed) return no('The PNG picture data is split in a way that is not allowed.')
      idat.push(data)
    } else if (idat.length > 0) idatClosed = true
    if (type === 'IEND') {
      ended = true
      keep.push(whole)
      break
    }
    if (type === 'PLTE') palette = true
    if (PNG_KEEP.has(type)) keep.push(whole)
    else if (type[0] === type[0].toUpperCase()) return no(`The PNG file has a part this server does not understand (${type}).`)
    else removed.add(`PNG ${type} chunk`)
  }
  if (!ihdr) return no('The PNG file has no header.')
  if (!ended) return no('The PNG file is cut off (no end marker).')
  if (at < buf.length) return no('The file carries extra data after the end of the picture (it could be another file hidden inside). Export the picture again.')
  if (idat.length === 0) return no('The PNG file has no picture data.')
  if (ihdr.color === 3 && !palette) return no('The PNG file uses a palette but has none (the file is damaged).')
  const dim = dimensionsProblem(ihdr.width, ihdr.height)
  if (dim) return no(dim)
  const bpp = CHANNELS[ihdr.color] * ihdr.depth
  const expected = pngRawSize(ihdr.width, ihdr.height, bpp, ihdr.interlace === 1)
  const got = await inflatedSize(Buffer.concat(idat), expected)
  if (got !== expected) return no('The PNG picture data does not match its size (the file is damaged or not a real picture).')
  const bytes = Buffer.concat(keep)
  return { ok: true, format: 'png', width: ihdr.width, height: ihdr.height, bytes, sha256: '', removed: [...removed] }
}

// ── JPEG ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const SOF = new Set([0xc0, 0xc1, 0xc2])
/** Lossless, hierarchical and arithmetic-coded frames: valid JPEG, but Windows' decoder does not show them (review M-2). */
const SOF_UNSUPPORTED = new Set([0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])
const JPEG_KEEP = new Set([0xdb, 0xc4, 0xdd, 0xcc]) // quantisation, Huffman, restart interval, arithmetic conditioning
const APP_NAMES: Record<number, string> = { 0xe0: 'JFIF/APP0', 0xe1: 'EXIF or XMP (APP1)', 0xe2: 'ICC profile or MPF (APP2)', 0xed: 'IPTC (APP13)', 0xee: 'Adobe (APP14)' }

function checkJpeg(buf: Buffer): ImageCheck {
  const out: Buffer[] = [Buffer.from([0xff, 0xd8])]
  const removed = new Set<string>()
  let at = 2
  let frame: { width: number; height: number } | null = null
  let scans = 0
  let ended = false
  while (at < buf.length) {
    if (buf[at] !== 0xff) return no('The JPEG file is damaged.')
    while (at < buf.length && buf[at] === 0xff) at++ // fill bytes
    if (at >= buf.length) return no('The JPEG file is cut off.')
    const marker = buf[at]
    at++
    if (marker === 0xd9) {
      ended = true
      out.push(Buffer.from([0xff, 0xd9]))
      break
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) return no('The JPEG file is damaged.')
    if (at + 2 > buf.length) return no('The JPEG file is cut off.')
    const len = buf.readUInt16BE(at)
    if (len < 2 || at + len > buf.length) return no('The JPEG file is damaged.')
    const seg = buf.subarray(at - 2, at + len)
    const body = buf.subarray(at + 2, at + len)
    at += len
    if (SOF_UNSUPPORTED.has(marker)) return no('The JPEG uses a lossless, hierarchical or arithmetic-coded format that Windows does not show as a wallpaper: export it as a standard JPEG.')
    if (SOF.has(marker)) {
      if (frame) return no('The JPEG file holds more than one picture: upload a single still picture.')
      if (body.length < 6) return no('The JPEG header is not valid.')
      frame = { height: body.readUInt16BE(1), width: body.readUInt16BE(3) }
      if (frame.height === 0) return no('The JPEG header is not valid (no height).')
      out.push(seg)
    } else if (JPEG_KEEP.has(marker)) out.push(seg)
    else if (marker === 0xee && body.subarray(0, 5).toString('latin1') === 'Adobe') out.push(seg) // the colour transform (needed to decode)
    else if (marker === 0xda) {
      if (!frame) return no('The JPEG picture data comes before its header.')
      scans++
      out.push(seg)
      // Entropy-coded data: up to the next marker that is not a stuffed 0xFF00 or a restart marker.
      const start = at
      while (at < buf.length) {
        if (buf[at] === 0xff && at + 1 < buf.length) {
          const n = buf[at + 1]
          if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) { at += 2; continue }
          if (n === 0xff) { at++; continue }
          break
        }
        at++
      }
      if (at >= buf.length) return no('The JPEG file is cut off (no end marker).')
      out.push(buf.subarray(start, at))
    } else if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
      removed.add(marker === 0xfe ? 'JPEG comment' : (APP_NAMES[marker] ?? `JPEG APP${marker - 0xe0}`))
    } else if (marker === 0xdc) {
      return no('The JPEG file uses a feature this server does not accept (DNL).')
    } else {
      return no(`The JPEG file has a part this server does not understand (marker ${marker.toString(16)}).`)
    }
  }
  if (!ended) return no('The JPEG file is cut off (no end marker).')
  if (at < buf.length) return no('The file carries extra data after the end of the picture (it could be another file hidden inside). Export the picture again.')
  if (!frame || scans === 0) return no('The JPEG file has no picture.')
  const dim = dimensionsProblem(frame.width, frame.height)
  if (dim) return no(dim)
  return { ok: true, format: 'jpg', width: frame.width, height: frame.height, bytes: Buffer.concat(out), sha256: '', removed: [...removed] }
}

// ── BMP ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
function checkBmp(buf: Buffer): ImageCheck {
  if (buf.length < 54) return no('The BMP file is cut off.')
  const declared = buf.readUInt32LE(2)
  const offset = buf.readUInt32LE(10)
  const dib = buf.readUInt32LE(14)
  if (![40, 108, 124].includes(dib)) return no('Only Windows BMP files (version 3, 4 or 5 header) are accepted.')
  const width = buf.readInt32LE(18)
  const rawHeight = buf.readInt32LE(22)
  const planes = buf.readUInt16LE(26)
  const bpp = buf.readUInt16LE(28)
  const compression = buf.readUInt32LE(30)
  if (planes !== 1 || ![1, 4, 8, 16, 24, 32].includes(bpp)) return no('The BMP header is not valid.')
  if (compression !== 0 && compression !== 3) return no('Only uncompressed BMP files are accepted.')
  if (dib === 124 && buf.length >= 14 + 124 && buf.readUInt32LE(14 + 112) !== 0) {
    return no('BMP files with an embedded colour profile are not accepted: save it again without one, or as PNG.')
  }
  const height = Math.abs(rawHeight)
  const dim = dimensionsProblem(width, height)
  if (dim) return no(dim)
  const rowBytes = Math.floor((bpp * width + 31) / 32) * 4
  const pixels = rowBytes * height
  if (offset < 14 + dib || offset + pixels > buf.length) return no('The BMP file is cut off or its header is not valid.')
  // Review M-1: nothing may sit between the header (with its colour masks and palette) and the pixels.
  const used = buf.readUInt32LE(46)
  const colours = bpp <= 8 ? (used || 2 ** bpp) : used
  const expectedOffset = 14 + dib + (dib === 40 && compression === 3 ? 12 : 0) + colours * 4
  if (offset > expectedOffset) return no('The BMP file has extra data between its header and its picture: save it again, or as PNG.')
  if (declared !== buf.length) return no('The BMP file size does not match its header.')
  const tail = buf.subarray(offset + pixels)
  if (tail.length > 3 || tail.some((b) => b !== 0)) return no('The file carries extra data after the end of the picture (it could be another file hidden inside). Export the picture again.')
  return { ok: true, format: 'bmp', width, height, bytes: buf, sha256: '', removed: [] }
}

/**
 * Checks one uploaded file (its bytes and its name) and returns the cleaned picture or the reason in plain words.
 */
export async function checkImage(input: Buffer, fileName: string): Promise<ImageCheck> {
  if (input.length === 0) return no('The file is empty.')
  if (input.length > MAX_IMAGE_BYTES) return no(`The file is ${(input.length / 1048576).toFixed(1)} MB: at most 10 MB.`)
  const ext = (/\.([A-Za-z0-9]{1,8})$/.exec(fileName.trim())?.[1] ?? '').toLowerCase()
  if (ext === 'scr') return no('A .scr screensaver is a program (an executable package), not a picture: it cannot be uploaded in this release. Choose one of the Windows screensavers in the policy instead.')
  const kind = sniff(input)
  if (kind === 'exe' || kind === 'zip') return no('This is a program or an archive, not a picture.')
  if (kind === 'gif' || kind === 'webp' || kind === 'svg' || kind === 'tiff' || kind === null) {
    return no('Only PNG, JPEG and BMP pictures are accepted (not GIF, WebP, SVG, TIFF, HEIC or other files).')
  }
  if (!(ext in EXT)) return no('The file name must end in .png, .jpg, .jpeg or .bmp.')
  if (EXT[ext] !== kind) return no(`The file is called .${ext} but its content is ${FORMAT_NAME[kind]}. Rename it or export it again.`)
  const marker = foreignText(input)
  if (marker) return no('The file also contains web-page, script or document text: it is not accepted as a picture.')
  const r = kind === 'png' ? await checkPng(input) : kind === 'jpg' ? checkJpeg(input) : checkBmp(input)
  if (!r.ok) return r
  return { ...r, sha256: createHash('sha256').update(r.bytes).digest('hex') }
}
