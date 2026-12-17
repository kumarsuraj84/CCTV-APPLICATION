import type { MetadataRoute } from 'next'

// The install description (served as /manifest.webmanifest; proxy.ts lets exactly this path through without sign-in) that lets people
// install CityKart Drishti as an app on a PC (Chrome, Edge) and on Android and iPhone home screens (UI-1, as in Citykart Desk). There is no
// store, no APK and no app update: the installed app always shows the live site. Icons: scripts/make-app-icons.mjs.
// Installing needs HTTPS (or localhost).
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'CityKart Drishti',
    short_name: 'Drishti',
    description: 'Cameras, devices and Wi-Fi at a glance',
    start_url: '/home',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    theme_color: '#1A4D8F',
    background_color: '#FFFFFF',
    icons: [
      { src: '/app-icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/app-icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/app-icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  }
}
