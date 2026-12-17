import type { Metadata, Viewport } from 'next'
import { JetBrains_Mono, Manrope } from 'next/font/google'
import { connection } from 'next/server'
import { Toaster } from 'sonner'
import { APPLE_WEB_APP, ROOT_METADATA, THEME_COLOR } from '@/lib/brand'
import './globals.css'

const manrope = Manrope({ variable: '--font-manrope', subsets: ['latin'], display: 'swap' })
const jetbrainsMono = JetBrains_Mono({ variable: '--font-jetbrains', subsets: ['latin'], display: 'swap' })

// Title, description and app name come from lib/brand.ts; the browser icons are app/icon.png, app/icon1.png and app/apple-icon.png
// (the compact CityKart Drishti mark from public/brand/; app/apple-icon.png has a white safe margin, = public/apple-touch-icon.png).
export const metadata: Metadata = { ...ROOT_METADATA, appleWebApp: APPLE_WEB_APP }
export const viewport: Viewport = { themeColor: THEME_COLOR }

// One theme only (UI-1: the CK Desk Blue theme): no theme switch and no saved theme.
// P3-1 (CSP, D-12): every page is rendered per request, so Next.js can put this request's nonce (proxy.ts) on its scripts. A page
// built ahead of time would carry no nonce and its scripts would be refused (Next.js 16 CSP guide, "Forcing dynamic rendering").
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  await connection()
  return (
    <html lang="en" className={`${manrope.variable} ${jetbrainsMono.variable} h-full antialiased`}>
      <body className="h-full">
        {children}
        <Toaster richColors position="bottom-right" />
      </body>
    </html>
  )
}
