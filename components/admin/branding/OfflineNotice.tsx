'use client'

import { useSyncExternalStore } from 'react'

// W-1: the branding forms say plainly when this browser is offline (a publish or an upload would fail): nothing is sent then.
const subscribe = (fn: () => void) => {
  window.addEventListener('online', fn)
  window.addEventListener('offline', fn)
  return () => {
    window.removeEventListener('online', fn)
    window.removeEventListener('offline', fn)
  }
}

export function useOnline(): boolean {
  return useSyncExternalStore(subscribe, () => navigator.onLine, () => true)
}

export function OfflineNotice() {
  const online = useOnline()
  if (online) return null
  return (
    <p role="status" className="rounded-lg border border-amber-500 bg-amber-50 p-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
      This browser is offline. Nothing can be uploaded or published until the connection is back.
    </p>
  )
}