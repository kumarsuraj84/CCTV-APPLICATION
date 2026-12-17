'use client'

import { useRef } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { Menu, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { NavItem } from '@/lib/nav'
import { ICONS } from './icons'
import { InstallAppButton } from './InstallAppButton'
import { currentHref, NavSections } from './Sidebar'

// Bottom bar for phones and tablets (below lg, where the sidebar is hidden), CK Desk section 6: the pages marked `mobile` in the shared
// navigation list, then "Menu", which opens a left drawer with every other page the person may open (Playback, Groups, Wi-Fi, the admin
// pages), grouped like the sidebar. The drawer is a disclosure (<details>), so it also opens without script. A named navigation, the
// current page marked for screen readers, visible keyboard focus.
const ITEM =
  'flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 py-2 text-[11px] font-medium text-muted-foreground transition-colors ' +
  'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--ring)]'

export function MobileNav({ items, more = [] }: { items: NavItem[]; more?: NavItem[] }) {
  const pathname = usePathname()
  const current = currentHref([...items, ...more], pathname)
  const drawer = useRef<HTMLDetailsElement>(null)
  const close = () => drawer.current?.removeAttribute('open')
  return (
    <nav aria-label="Main" className="fixed inset-x-0 bottom-0 z-40 flex border-t border-border bg-card pb-[env(safe-area-inset-bottom)] shadow-[0_-4px_16px_-8px_oklch(0.25_0.04_255/0.18)] lg:hidden">
      {items.map(({ href, label, mobileLabel, icon }) => {
        const Icon = ICONS[icon]
        const active = href === current
        return (
          <Link key={href} href={href} aria-current={active ? 'page' : undefined} className={cn(ITEM, active && 'font-bold text-primary')}>
            <span className={cn('grid h-7 w-10 place-items-center rounded-lg', active && 'nav-active')}>
              <Icon aria-hidden="true" className="size-[18px]" />
            </span>
            {mobileLabel ?? label}
          </Link>
        )
      })}
      {more.length > 0 && (
        <details ref={drawer} className="group flex flex-1">
          <summary className={cn(ITEM, 'cursor-pointer list-none [&::-webkit-details-marker]:hidden', more.some((i) => i.href === current) && 'font-bold text-primary')}>
            <span className="grid h-7 w-10 place-items-center rounded-lg group-open:bg-muted">
              <Menu aria-hidden="true" className="size-[18px]" />
            </span>
            Menu
          </summary>
          <div className="fixed inset-0 z-50 flex">
            <div aria-hidden="true" className="absolute inset-0 bg-black/40 backdrop-blur-[2px]" onClick={close} />
            <div className="relative flex h-full w-[260px] max-w-[85vw] flex-col border-r border-sidebar-border bg-sidebar shadow-2xl">
              <div className="flex h-14 shrink-0 items-center justify-between border-b border-sidebar-border px-4">
                <span className="text-[10.5px] font-bold tracking-[0.12em] text-sidebar-muted uppercase">Menu</span>
                <button type="button" onClick={close} aria-label="Close the menu" className="k3d-iconbtn">
                  <X aria-hidden="true" />
                </button>
              </div>
              <div className="flex-1 space-y-1 overflow-y-auto px-2 py-3">
                <NavSections items={more} current={current} onNavigate={close} remember={false} />
                <div className="mt-2 border-t border-sidebar-border pt-2"><InstallAppButton variant="menu" /></div>
              </div>
            </div>
          </div>
        </details>
      )}
    </nav>
  )
}
