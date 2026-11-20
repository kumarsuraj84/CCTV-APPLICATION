import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { checkImage, MAX_IMAGE_BYTES, pngRawSize, sniff } from '@/lib/branding/image'
import { bmp, jpeg, png, pngChunk } from '../helpers/images'

// W-1 brief items 2 and 5: an uploaded picture is checked on the server: PNG / JPEG / BMP only (by content and name), at most 10 MB,
// real dimensions, never animated, never a polyglot, metadata removed and recorded. Synthetic pictures only (tests/helpers/images.ts).

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

describe('branding pictures: accepted and cleaned', () => {
  it('a PNG: its size from the header, the picture data checked against it, text and EXIF chunks removed, the hash of the cleaned bytes', async () => {
    const file = png(640, 480, { before: [pngChunk('tEXt', Buffer.from('Author\0Somebody', 'latin1')), pngChunk('eXIf', Buffer.from('MM\0*', 'latin1')), pngChunk('sRGB', Buffer.from([0]))] })
    const r = await checkImage(file, 'store.png')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r).toMatchObject({ format: 'png', width: 640, height: 480 })
    expect(r.removed.sort()).toEqual(['PNG eXIf chunk', 'PNG tEXt chunk'])
    expect(r.bytes.includes(Buffer.from('Somebody'))).toBe(false)
    expect(r.bytes.includes(Buffer.from('sRGB'))).toBe(true) // colour information stays
    expect(r.sha256).toBe(sha(r.bytes))
    expect(r.bytes.length).toBeLessThan(file.length)
  })

  it('an interlaced PNG: the seven passes are counted exactly', async () => {
    const w = 333
    const h = 250
    const r = await checkImage(png(w, h, { interlace: true, rawSize: pngRawSize(w, h, 24, true) }), 'x.png')
    expect(r.ok).toBe(true)
  })

  it('a JPEG: EXIF (with a location) and the comment removed, the frame size read, ends at its end marker', async () => {
    const file = jpeg(1920, 1080, { exif: true, comment: 'shot on a phone' })
    const r = await checkImage(file, 'Banner.JPEG')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r).toMatchObject({ format: 'jpg', width: 1920, height: 1080 })
    expect(r.removed.sort()).toEqual(['EXIF or XMP (APP1)', 'JFIF/APP0', 'JPEG comment'])
    expect(r.bytes.includes(Buffer.from('GPS-LATITUDE'))).toBe(false)
    expect(r.bytes.includes(Buffer.from('shot on a phone'))).toBe(false)
    expect(r.bytes.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]))
    expect(r.bytes.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]))
  })

  it('a BMP: uncompressed, its pixel array exactly as its header says', async () => {
    const r = await checkImage(bmp(800, 600), 'a.bmp')
    expect(r).toMatchObject({ ok: true, format: 'bmp', width: 800, height: 600, removed: [] })
  })
})

describe('branding pictures: refused, with the reason in plain words', () => {
  const refused = async (file: Buffer, name: string, words: RegExp) => {
    const r = await checkImage(file, name)
    expect(r.ok, name).toBe(false)
    if (!r.ok) expect(r.error, name).toMatch(words)
  }

  it('bad types: GIF, WebP, SVG, TIFF, a program, an archive, unknown bytes; a .scr is an executable package', async () => {
    await refused(Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00', 'latin1'), 'a.gif', /Only PNG, JPEG and BMP/)
    await refused(Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1'), 'a.webp', /Only PNG, JPEG and BMP/)
    await refused(Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'), 'a.png', /Only PNG, JPEG and BMP/)
    await refused(Buffer.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0]), 'a.tif', /Only PNG, JPEG and BMP/)
    await refused(Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]), 'wallpaper.png', /program or an archive/)
    await refused(Buffer.from([0x50, 0x4b, 3, 4, 0, 0]), 'wallpaper.jpg', /program or an archive/)
    await refused(Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]), 'Branded.scr', /executable package/)
    await refused(png(640, 480), 'Branded.scr', /executable package/) // a picture renamed .scr is not a screensaver either
    await refused(Buffer.from('hello world'), 'a.png', /Only PNG, JPEG and BMP/)
    await refused(Buffer.alloc(0), 'a.png', /empty/)
  })

  it('the name must agree with the content', async () => {
    await refused(png(640, 480), 'photo.jpg', /called \.jpg but its content is PNG/)
    await refused(jpeg(640, 480), 'photo.bmp', /called \.bmp but its content is JPEG/)
    await refused(png(640, 480), 'photo.webp', /must end in \.png, \.jpg, \.jpeg or \.bmp/)
  })

  it('oversized: more than 10 MB is refused before it is parsed', async () => {
    const big = Buffer.concat([png(640, 480), Buffer.alloc(MAX_IMAGE_BYTES)])
    await refused(big, 'big.png', /at most 10 MB/)
  })

  it('dimensions: too small for a wallpaper, too large a side, too many pixels', async () => {
    await refused(png(100, 100), 'tiny.png', /at least 320 x 240/)
    await refused(png(17000, 2, { rawSize: 10 }), 'wide.png', /at most 16384 pixels a side/)
    await refused(png(9000, 5000, { rawSize: 10 }), 'huge.png', /40 megapixels/) // judged from the header, before any data is inflated
  })

  it('animated: an APNG is refused', async () => {
    await refused(png(640, 480, { before: [pngChunk('acTL', Buffer.alloc(8))] }), 'anim.png', /Animated images are not accepted/)
  })

  it('polyglots: data after the picture\'s end (a ZIP, a second picture), and script or web-page text anywhere', async () => {
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(40, 1)])
    await refused(Buffer.concat([png(640, 480), zip]), 'p.png', /extra data after the end of the picture/)
    await refused(jpeg(640, 480, { trailing: jpeg(320, 240) }), 'p.jpg', /extra data after the end of the picture/)
    await refused(bmp(640, 480, { trailing: Buffer.from('PK\x03\x04hidden', 'latin1') }), 'p.bmp', /extra data after the end of the picture/)
    await refused(jpeg(640, 480, { comment: '<script>alert(1)</script>' }), 'p.jpg', /web-page, script or document text/)
    await refused(png(640, 480, { before: [pngChunk('tEXt', Buffer.from('x\0<?php system($_GET[1]); ?>', 'latin1'))] }), 'p.png', /web-page, script or document text/)
    await refused(Buffer.concat([png(640, 480).subarray(0, 60), Buffer.from('%PDF-1.7')]), 'p.png', /web-page, script or document text/)
  })

  it('damaged or fake pictures: a checksum, a picture-data size, a second JPEG frame, a cut-off file, an RLE BMP', async () => {
    const good = png(640, 480)
    const bad = Buffer.from(good)
    bad[40] ^= 0xff // inside IHDR or IDAT: its checksum no longer matches
    await refused(bad, 'b.png', /damaged/)
    await refused(png(640, 480, { rawSize: 100 }), 'short.png', /does not match its size/)
    await refused(jpeg(640, 480, { secondFrame: true }), 'two.jpg', /more than one picture/)
    await refused(jpeg(640, 480).subarray(0, 120), 'cut.jpg', /cut off|damaged/)
    await refused(jpeg(640, 480).subarray(0, -2), 'noend.jpg', /cut off/)
    await refused(bmp(640, 480, { compression: 1 }), 'rle.bmp', /Only uncompressed BMP/)
  })

  it('fix round 1 (review M-1, M-2): only what Windows shows; no hidden gap in a BMP', async () => {
    const j = jpeg(640, 480)
    const at = j.indexOf(Buffer.from([0xff, 0xc0]))
    const lossless = Buffer.from(j)
    lossless[at + 1] = 0xc3
    await refused(lossless, 'l.jpg', /lossless, hierarchical or arithmetic-coded/)
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(640, 0)
    ihdr.writeUInt32BE(480, 4)
    ihdr[8] = 8
    ihdr[9] = 3
    const noPalette = Buffer.concat([png(640, 480).subarray(0, 8), pngChunk('IHDR', ihdr), pngChunk('IDAT', Buffer.from([0x78, 0x9c, 3, 0, 0, 0, 0, 1])), pngChunk('IEND')])
    await refused(noPalette, 'p.png', /uses a palette but has none/)
    const b = bmp(640, 480)
    const gap = Buffer.concat([b.subarray(0, 54), Buffer.from('PK\x05\x06hidden-record...'.padEnd(32, '.'), 'latin1'), b.subarray(54)])
    gap.writeUInt32LE(gap.length, 2)
    gap.writeUInt32LE(54 + 32, 10)
    await refused(gap, 'g.bmp', /extra data between its header and its picture/)
  })

  it('sniffs by content, not by name', () => {
    expect(sniff(png(320, 240))).toBe('png')
    expect(sniff(jpeg(320, 240))).toBe('jpg')
    expect(sniff(bmp(320, 240))).toBe('bmp')
    expect(sniff(Buffer.from('GIF87a'))).toBe('gif')
    expect(sniff(Buffer.from('nothing'))).toBeNull()
  })
})
