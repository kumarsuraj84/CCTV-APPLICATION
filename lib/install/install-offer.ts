// Chrome's install offer (`beforeinstallprompt`), kept ONCE for the whole page (installable app, stage 1).
// Chrome sends the offer once per page load. Each "Install app" button used to keep it for itself, so the copy a phone user actually sees
// (inside the More drawer, which only appears later) never had it, and a hidden copy swallowed it (final review, 4 Dec 2026).
// Listening starts as soon as this module loads in the browser, before any button is on screen; every button reads from here.

/** Chrome's install offer (not in the TypeScript DOM types). */
export type InstallOffer = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> }

let offer: InstallOffer | null = null
let installed = false
let version = 0
const listeners = new Set<() => void>()

function changed() {
  version++
  listeners.forEach((l) => l())
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault()               // keep Chrome's own mini-bar away; our button opens the install box instead
    offer = e as InstallOffer
    changed()
  })
  window.addEventListener('appinstalled', () => {
    offer = null
    installed = true
    changed()
  })
}

/** For useSyncExternalStore: call `onChange` whenever the offer or the installed state changes. */
export function subscribeInstallOffer(onChange: () => void): () => void {
  listeners.add(onChange)
  return () => { listeners.delete(onChange) }
}

/** Changes every time the state below changes (the useSyncExternalStore snapshot). */
export function installOfferVersion(): number {
  return version
}

export function hasInstallOffer(): boolean {
  return offer !== null
}

export function appWasInstalled(): boolean {
  return installed
}

/**
 * Opens Chrome's install box with the kept offer. An offer can be used only once, so it is cleared FIRST: a second click (a fast double tap,
 * another copy of the button) never reuses it. A failing box counts as 'failed', never as an error thrown at the page.
 */
export async function openInstallOffer(): Promise<'accepted' | 'dismissed' | 'failed'> {
  const o = offer
  if (!o) return 'failed'
  offer = null
  changed()
  try {
    await o.prompt()
    const { outcome } = await o.userChoice
    if (outcome === 'accepted') { installed = true; changed() }
    return outcome
  } catch {
    return 'failed'
  }
}
