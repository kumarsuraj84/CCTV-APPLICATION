/**
 * Which "Install app" help fits this device (UI-1 install app, copied from Citykart Desk tests/unit/install-mode.test.ts).
 */
import { describe, it, expect } from 'vitest'
import { detectInstallMode } from '@/lib/install/install-mode'

const UA = {
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  macSafari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
  androidChrome: 'Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  windowsChrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
}

const env = (over: Partial<Parameters<typeof detectInstallMode>[0]>) =>
  detectInstallMode({ userAgent: '', maxTouchPoints: 0, standalone: false, hasInstallPrompt: false, ...over })

describe('detectInstallMode', () => {
  it('standalone wins over everything', () => {
    expect(env({ userAgent: UA.androidChrome, standalone: true, hasInstallPrompt: true })).toBe('installed')
    expect(env({ userAgent: UA.iphone, maxTouchPoints: 5, standalone: true })).toBe('installed')
  })

  it('an iPhone gets the iPhone steps', () => {
    expect(env({ userAgent: UA.iphone, maxTouchPoints: 5 })).toBe('ios')
  })

  it('iPad with desktop user agent is ios', () => {
    expect(env({ userAgent: UA.macSafari, maxTouchPoints: 5 })).toBe('ios')
  })

  it('a real Mac (no touch) gets nothing', () => {
    expect(env({ userAgent: UA.macSafari, maxTouchPoints: 0 })).toBe('none')
  })

  it('Android Chrome with an install offer gets one-tap install, without it the menu help', () => {
    expect(env({ userAgent: UA.androidChrome, maxTouchPoints: 5, hasInstallPrompt: true })).toBe('prompt')
    expect(env({ userAgent: UA.androidChrome, maxTouchPoints: 5 })).toBe('android-menu')
  })

  it('a desktop Chrome with an install offer gets one-tap install, without it nothing', () => {
    expect(env({ userAgent: UA.windowsChrome, hasInstallPrompt: true })).toBe('prompt')
    expect(env({ userAgent: UA.windowsChrome })).toBe('none')
  })
})
