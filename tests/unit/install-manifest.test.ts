import { readFileSync } from 'node:fs'
import path from 'node:path'
import { NextRequest } from 'next/server'
import { describe, expect, it, vi } from 'vitest'

// UI-1 "Install app" (as in Citykart Desk): the install description, its icon files at their stated sizes, the iPhone and theme metadata,
// and the proxy letting exactly /manifest.webmanifest through without sign-in. No service worker.

const ROOT = path.resolve(__dirname, '../..')
const getUser = vi.fn(async () => ({ data: { user: null } }))
vi.mock('@supabase/ssr', () => ({ createServerClient: () => ({ auth: { getUser } }) }))

/** Width and height from a PNG's IHDR chunk. */
function pngSize(file: string): [number, number] {
  const b = readFileSync(path.join(ROOT, 'public', file))
  expect(b.subarray(1, 4).toString('latin1'), file).toBe('PNG')
  return [b.readUInt32BE(16), b.readUInt32BE(20)]
}

describe('manifest', () => {
  it('names CityKart Drishti, starts at /home, standalone, Blue theme colour', async () => {
    const { default: manifest } = await import('@/app/manifest')
    const m = manifest()
    expect(m).toMatchObject({ id: '/', name: 'CityKart Drishti', short_name: 'Drishti', start_url: '/home', scope: '/', display: 'standalone', theme_color: '#1A4D8F', background_color: '#FFFFFF' })
  })

  it('every icon file exists at its stated size, with one maskable 512', async () => {
    const { default: manifest } = await import('@/app/manifest')
    const icons = manifest().icons ?? []
    expect(icons.map((i) => i.sizes)).toEqual(['192x192', '512x512', '512x512'])
    expect(icons.filter((i) => i.purpose === 'maskable')).toHaveLength(1)
    for (const i of icons) expect(pngSize(i.src.slice(1)).join('x'), i.src).toBe(i.sizes)
    expect(pngSize('apple-touch-icon.png')).toEqual([180, 180])
  })

  it('iPhone home-screen and theme metadata; no service worker', async () => {
    const { APPLE_WEB_APP, THEME_COLOR } = await import('@/lib/brand')
    expect(APPLE_WEB_APP).toEqual({ capable: true, title: 'Drishti', statusBarStyle: 'default' })
    expect(THEME_COLOR).toBe('#1A4D8F')
    const layout = readFileSync(path.join(ROOT, 'app/layout.tsx'), 'utf8')
    expect(layout).toMatch(/appleWebApp: APPLE_WEB_APP/)
    expect(layout).toMatch(/themeColor: THEME_COLOR/)
    expect(() => readFileSync(path.join(ROOT, 'public/sw.js'))).toThrow()
    expect(readFileSync(path.join(ROOT, 'components/layout/InstallAppButton.tsx'), 'utf8')).not.toMatch(/serviceWorker/)
  })
})

describe('proxy: the install description is public, nothing else new', () => {
  const run = async (p: string) => {
    const { proxy } = await import('@/proxy')
    return proxy(new NextRequest(new URL(p, 'http://localhost:3212')))
  }
  const toLogin = (res: Response) => res.status >= 300 && res.status < 400 && (res.headers.get('location') ?? '').includes('/login')

  it.each(['/manifest.webmanifest', '/app-icon-192.png', '/app-icon-512.png', '/app-icon-maskable-512.png', '/apple-touch-icon.png'])('%s loads without signing in', async (p) => {
    getUser.mockClear()
    expect(toLogin(await run(p))).toBe(false)
    expect(getUser).not.toHaveBeenCalled()
  })

  it.each(['/manifest.webmanifest/x', '/manifest.json', '/x/manifest.webmanifest', '/manifest.webmanifestx', '/home'])('%s still needs a signed-in person', async (p) => {
    expect(toLogin(await run(p))).toBe(true)
  })
})
