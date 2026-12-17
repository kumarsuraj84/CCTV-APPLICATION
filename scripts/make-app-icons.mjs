// Makes the home-screen icons for installing CityKart Drishti as an app (UI-1 "Install app", after Citykart Desk's scripts/make-app-icons.mjs).
// Source: the owner's own compact mark, public/brand/citykart-drishti-mark-512.png (square, transparent). It is only scaled (square to
// square, never stretched, cropped, recoloured or redrawn); the maskable and Apple icons only get a plain white safe margin around it.
// Uses sharp, which Next.js already installs (no new dependency). Run: node scripts/make-app-icons.mjs
//
// Writes into public/:
//   app-icon-192.png           192 x 192, transparent background kept
//   app-icon-512.png           512 x 512, transparent background kept
//   app-icon-maskable-512.png  512 x 512, mark 360 px centred on white (stays inside Android's round / squircle masks)
//   apple-touch-icon.png       180 x 180, mark 150 px centred on white (an iPhone shows black behind transparent pixels)
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = path.join(root, 'public', 'brand', 'citykart-drishti-mark-512.png')
const out = (name) => path.join(root, 'public', name)
const WHITE = { r: 255, g: 255, b: 255, alpha: 1 }

const resized = (px) => sharp(source).resize(px, px, { kernel: 'lanczos3', fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })

async function onWhite(canvas, logo, name) {
  const logoBuf = await resized(logo).png().toBuffer()
  await sharp({ create: { width: canvas, height: canvas, channels: 4, background: WHITE } })
    .composite([{ input: logoBuf, gravity: 'centre' }])
    .png()
    .toFile(out(name))
}

await resized(192).png().toFile(out('app-icon-192.png'))
await resized(512).png().toFile(out('app-icon-512.png'))
await onWhite(512, 360, 'app-icon-maskable-512.png')
await onWhite(180, 150, 'apple-touch-icon.png')
console.log(`icons written from ${path.relative(root, source)}`)
