import type { Metadata } from 'next'

// The product name shown in the app (directive "Design reference and branding"; P3-0). Plan 4 may move this into an admin settings screen.
export const BRAND = {
  name: 'CityKart Drishti',
  short: 'CKDRISHTI',
  subtitle: 'Cameras, devices and Wi-Fi at a glance',
} as const

// Browser title and description for every page (app/layout.tsx). A page title reads "Sign in — CityKart Drishti".
export const ROOT_METADATA = {
  title: { template: `%s — ${BRAND.name}`, default: BRAND.name },
  description: BRAND.subtitle,
  applicationName: BRAND.name,
} satisfies Metadata

// UI-1 "Install app" (as in Citykart Desk): an iPhone "Add to Home Screen" opens full-screen and is named Drishti. The Apple icon is the
// file app/apple-icon.png (file-based icons win over the metadata object), the same bytes as public/apple-touch-icon.png: the mark on a
// white safe margin (an iPhone shows black behind transparent pixels). The install description is app/manifest.ts.
export const APPLE_WEB_APP = { capable: true, title: 'Drishti', statusBarStyle: 'default' } as const
/** The browser bar colour of the installed app and of phones: the Blue theme's primary. */
export const THEME_COLOR = '#1A4D8F'
