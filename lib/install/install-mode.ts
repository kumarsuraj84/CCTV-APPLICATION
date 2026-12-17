// Which "Install app" help fits this device (copied from Citykart Desk, install-as-app stage 1, for UI-1).
// Pure: the caller reads the browser (user agent, touch points, display mode, whether Chrome offered installing) and passes it in.
//   installed     already running as the installed app: show nothing
//   prompt        the browser offered installing (Chrome / Edge `beforeinstallprompt`): one tap opens its own install box
//   ios           iPhone / iPad: Apple lets no site install itself, show "Share, then Add to Home Screen"
//   android-menu  another Android case (no offer yet, a dismissed offer, or another browser): show the browser-menu steps
//   none          a desktop browser that cannot install: show nothing

export type InstallMode = 'installed' | 'prompt' | 'ios' | 'android-menu' | 'none'

export function detectInstallMode(env: { userAgent: string; maxTouchPoints: number; standalone: boolean; hasInstallPrompt: boolean }): InstallMode {
  if (env.standalone) return 'installed'
  // an iPad on iPadOS 13+ reports itself as a desktop Mac; only the touch screen gives it away
  if (/iPhone|iPad|iPod/.test(env.userAgent) || (/Macintosh/.test(env.userAgent) && env.maxTouchPoints > 1)) return 'ios'
  if (env.hasInstallPrompt) return 'prompt'
  if (/Android/.test(env.userAgent)) return 'android-menu'
  return 'none'
}
