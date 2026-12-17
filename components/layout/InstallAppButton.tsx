'use client'

// "Install CityKart Drishti" as an app on a PC or a phone (UI-1, adapted from Citykart Desk's components/layout/InstallAppButton.tsx).
// No store, no APK and no app update: the installed app always shows the live site. No service worker.
// Chrome / Edge (desktop and Android): when the browser offers installing, one click opens its own install box.
// iPhone / iPad: Apple lets no site install itself, so the button shows "Share, then Add to Home Screen".
// Other Android cases: the browser-menu steps. Inside the installed app, or on a browser that cannot install: nothing at all.
// Renders nothing on the server and on the first client render (the device is only known in the browser), so there is no hydration
// mismatch. Chrome's offer is kept once for the whole page (lib/install/install-offer.ts), so every copy of this button (sign-in page,
// sidebar footer, phone Menu drawer) sees the same offer. Installing needs HTTPS or localhost.

import { useEffect, useState, useSyncExternalStore } from 'react'
import { Share, Smartphone } from 'lucide-react'
import { useModalA11y } from '@/components/ui/useModalA11y'
import { detectInstallMode, type InstallMode } from '@/lib/install/install-mode'
import { appWasInstalled, hasInstallOffer, installOfferVersion, openInstallOffer, subscribeInstallOffer } from '@/lib/install/install-offer'

const LABEL = 'Install CityKart Drishti'

/** Which install help fits this browser. */
export function readInstallMode(): InstallMode {
  if (appWasInstalled()) return 'installed'
  const standalone =
    window.matchMedia?.('(display-mode: standalone)').matches === true ||
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true
  return detectInstallMode({ userAgent: window.navigator.userAgent, maxTouchPoints: window.navigator.maxTouchPoints ?? 0, standalone, hasInstallPrompt: hasInstallOffer() })
}

/** `full`: a labelled button (sign-in page); `icon`: a small icon button (sidebar footer); `menu`: a row in the phone's Menu drawer. */
export function InstallAppButton({ variant }: { variant: 'full' | 'icon' | 'menu' }) {
  // Re-render whenever the page-wide offer changes; the server snapshot is fixed, the device is read only after mounting.
  useSyncExternalStore(subscribeInstallOffer, installOfferVersion, () => 0)
  const [mounted, setMounted] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { setMounted(true) }, [])

  const mode: InstallMode = mounted ? readInstallMode() : 'none'
  if (mode === 'installed' || mode === 'none') return null

  async function onClick() {
    if (mode === 'prompt') {
      // Used once, then gone for every copy; after "Cancel" the button falls back to the menu steps (Android) or hides (desktop).
      await openInstallOffer()
      return
    }
    setHelpOpen(true)
  }

  return (
    <>
      {variant === 'full' ? (
        <button type="button" onClick={onClick} className="k3d-btn-soft k3d-sm">
          <Smartphone aria-hidden="true" />
          {LABEL}
        </button>
      ) : variant === 'menu' ? (
        <button type="button" onClick={onClick}
          className="flex h-8 w-full items-center gap-2.5 rounded-md border border-transparent px-2.5 text-[13px] font-medium text-sidebar-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--ring)]">
          <Smartphone aria-hidden="true" className="size-4 text-sidebar-muted" />
          {LABEL}
        </button>
      ) : (
        <button type="button" onClick={onClick} title={LABEL} aria-label={LABEL}
          className="grid size-7 place-items-center rounded-md text-sidebar-muted transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--ring)]">
          <Smartphone aria-hidden="true" className="size-4" />
        </button>
      )}
      {helpOpen && <InstallHelp ios={mode === 'ios'} onClose={() => setHelpOpen(false)} />}
    </>
  )
}

function InstallHelp({ ios, onClose }: { ios: boolean; onClose: () => void }) {
  const title = ios ? 'Install CityKart Drishti on your iPhone or iPad' : 'Install CityKart Drishti on your phone'
  const dialog = useModalA11y({ onClose, label: title })
  return (
    <div {...dialog.props} className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
      <div className="k3d-dialog max-w-sm animate-in fade-in-0 zoom-in-95 duration-150">
        <div className="k3d-dialog-head">
          <div className="flex items-center gap-3">
            <span className="k3d-tile" aria-hidden="true"><Smartphone /></span>
            <h2 className="text-base font-bold leading-tight text-foreground">{title}</h2>
          </div>
        </div>
        <div className="px-5 py-4 text-sm text-muted-foreground">
          <ol className="list-decimal space-y-1.5 pl-4">
            {ios ? (
              <>
                <li>Tap the Share button <Share className="inline size-4 align-text-bottom text-foreground" aria-label="Share" /> (a square with an arrow pointing up).</li>
                <li>Choose &quot;Add to Home Screen&quot;, then tap Add.</li>
              </>
            ) : (
              <>
                <li>Open the browser menu (⋮ or ☰).</li>
                <li>Tap &quot;Install app&quot; or &quot;Add to Home screen&quot;.</li>
              </>
            )}
          </ol>
          <p className="mt-2">{ios ? 'Drishti then opens from its icon like an app.' : 'Already installed? Open Drishti from its icon on your home screen.'}</p>
        </div>
        <div className="k3d-dialog-foot !justify-end">
          <button type="button" onClick={onClose} className="k3d-btn">OK</button>
        </div>
      </div>
    </div>
  )
}
