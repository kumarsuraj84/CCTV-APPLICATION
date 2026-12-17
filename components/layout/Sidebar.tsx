'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { ChevronDown, LogOut, PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import { cn } from '@/lib/utils'
import { signOut } from '@/lib/actions/auth'
import type { NavItem } from '@/lib/nav'
import { ICONS } from './icons'
import { InstallAppButton } from './InstallAppButton'

export const NAV_GROUPS = ['Overview', 'CCTV Monitoring', 'Device Monitoring', 'Admin'] as const
const COLLAPSED_KEY = 'drishti-nav-collapsed'
const SECTIONS_KEY = 'drishti-nav'

/** The most specific item that matches the path (/locations/wifi is not "Locations"). */
export function currentHref(items: NavItem[], pathname: string): string | undefined {
  return items.map((i) => i.href).filter((h) => pathname === h || pathname.startsWith(h + '/')).sort((a, b) => b.length - a.length)[0]
}

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).map((n) => n[0]).join('').toUpperCase().slice(0, 2) || '?'
}

const FOCUS = 'focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--ring)]'

/** One navigation link in the CK Desk style (section 6.1): the active one is tinted with a thin primary edge and a bold icon. */
export function NavLink({ item, active, onNavigate }: { item: NavItem; active: boolean; onNavigate?: () => void }) {
  const Icon = ICONS[item.icon]
  return (
    <Link
      href={item.href}
      onClick={onNavigate}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'group flex h-8 items-center gap-2.5 rounded-md border px-2.5 text-[13px] font-medium transition-all duration-150',
        active
          ? 'border-primary/20 bg-sidebar-active text-primary shadow-[inset_0_1px_0_oklch(1_0_0/0.6)]'
          : 'border-transparent text-sidebar-foreground hover:bg-muted',
        FOCUS,
      )}
    >
      <Icon aria-hidden="true" className={cn('size-4 shrink-0', active ? 'text-primary' : 'text-sidebar-muted group-hover:text-foreground')} strokeWidth={active ? 2.5 : 2} />
      <span className="flex-1 truncate leading-none">{item.label}</span>
    </Link>
  )
}

/** The sections with their uppercase headings; a heading folds its section (what a person folds is remembered on this computer). */
export function NavSections({ items, current, onNavigate, remember = true }: { items: NavItem[]; current: string | undefined; onNavigate?: () => void; remember?: boolean }) {
  const [open, setOpen] = useState<Record<string, boolean>>({})
  useEffect(() => {
    if (!remember) return
    try {
      const saved = localStorage.getItem(SECTIONS_KEY)
      // Read after mount so the server and the first client render agree.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (saved) setOpen(JSON.parse(saved))
    } catch { /* ignore */ }
  }, [remember])
  const toggle = (group: string) =>
    setOpen((prev) => {
      const next = { ...prev, [group]: prev[group] === false }
      if (remember) try { localStorage.setItem(SECTIONS_KEY, JSON.stringify(next)) } catch { /* ignore */ }
      return next
    })
  return (
    <>
      {NAV_GROUPS.map((group) => {
        const list = items.filter((i) => i.group === group)
        if (list.length === 0) return null
        const links = (
          <ul className="space-y-0.5">
            {list.map((item) => (
              <li key={item.href}><NavLink item={item} active={item.href === current} onNavigate={onNavigate} /></li>
            ))}
          </ul>
        )
        if (group === 'Overview') return <div key={group} className="pb-1">{links}</div>
        const isOpen = open[group] !== false
        const id = `nav-${group.replace(/\s+/g, '-').toLowerCase()}`
        return (
          <div key={group}>
            <button
              type="button"
              onClick={() => toggle(group)}
              aria-expanded={isOpen}
              aria-controls={id}
              className={cn('mb-0.5 flex w-full items-center justify-between rounded-md px-2.5 py-1 text-[10.5px] font-bold tracking-[0.12em] text-sidebar-muted uppercase transition-colors hover:text-foreground', FOCUS)}
            >
              <span>{group}</span>
              <ChevronDown aria-hidden="true" className={cn('size-3 transition-transform duration-200', isOpen ? '' : '-rotate-90')} />
            </button>
            <div id={id} hidden={!isOpen}>{links}</div>
          </div>
        )
      })}
    </>
  )
}

// Desktop sidebar (lg and wider): 200 px, collapsible to a 64 px icon rail (remembered on this computer), sections with collapsible
// uppercase headings, a user card at the foot. The items and their capability gating are unchanged (lib/nav.ts).
export function Sidebar({ items, user }: { items: NavItem[]; user?: { name: string; role: string } }) {
  const pathname = usePathname()
  const current = currentHref(items, pathname)
  const [collapsed, setCollapsed] = useState(false)
  useEffect(() => {
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setCollapsed(localStorage.getItem(COLLAPSED_KEY) === '1')
    } catch { /* ignore */ }
  }, [])
  const toggleCollapsed = () =>
    setCollapsed((prev) => {
      try { localStorage.setItem(COLLAPSED_KEY, prev ? '0' : '1') } catch { /* ignore */ }
      return !prev
    })

  return (
    // Stays in view, full height under the 64 px top bar, while a long page scrolls.
    <aside className={cn('sticky top-16 hidden h-[calc(100dvh-4rem)] shrink-0 flex-col self-start border-r border-sidebar-border bg-sidebar text-sidebar-foreground transition-[width] duration-200 lg:flex', collapsed ? 'w-16' : 'w-[200px]')}>
      <div className={cn('flex shrink-0 items-center px-2 pt-2', collapsed ? 'justify-center' : 'justify-end')}>
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-label={collapsed ? 'Expand the menu' : 'Collapse the menu'}
          title={collapsed ? 'Expand the menu' : 'Collapse the menu'}
          className={cn('grid size-7 place-items-center rounded-md text-sidebar-muted transition-colors hover:bg-muted hover:text-foreground', FOCUS)}
        >
          {collapsed ? <PanelLeftOpen aria-hidden="true" className="size-4" /> : <PanelLeftClose aria-hidden="true" className="size-4" />}
        </button>
      </div>
      {collapsed ? (
        <nav aria-label="Main" className="flex-1 space-y-1 overflow-x-hidden overflow-y-auto px-2 py-2">
          {items.map((item) => {
            const Icon = ICONS[item.icon]
            const active = item.href === current
            return (
              <Link
                key={item.href}
                href={item.href}
                title={item.label}
                aria-label={item.label}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'flex h-9 items-center justify-center rounded-md border transition-colors',
                  active ? 'border-primary/20 bg-sidebar-active text-primary' : 'border-transparent text-sidebar-muted hover:bg-muted hover:text-foreground',
                  FOCUS,
                )}
              >
                <Icon aria-hidden="true" className="size-4 shrink-0" strokeWidth={active ? 2.5 : 2} />
              </Link>
            )
          })}
        </nav>
      ) : (
        <nav aria-label="Main" className="flex-1 space-y-1 overflow-y-auto px-2 py-3">
          <NavSections items={items} current={current} />
        </nav>
      )}
      {user && (
        <div className="shrink-0 border-t border-sidebar-border p-3">
          {collapsed ? (
            <div className="flex flex-col items-center gap-2">
              <InstallAppButton variant="icon" />
              <span aria-hidden="true" title={user.name} className="grid size-8 place-items-center rounded-lg bg-gradient-to-br from-primary-glow to-primary text-xs font-bold text-primary-foreground shadow-sm">{initials(user.name)}</span>
              <form action={signOut}>
                <button type="submit" aria-label="Sign out" title="Sign out" className={cn('grid size-7 place-items-center rounded-md text-sidebar-muted transition-colors hover:bg-muted hover:text-foreground', FOCUS)}>
                  <LogOut aria-hidden="true" className="size-4" />
                </button>
              </form>
            </div>
          ) : (
            <div className="flex items-center gap-2.5 rounded-xl border border-sidebar-border bg-muted/40 px-2 py-2 shadow-[inset_0_1px_0_var(--k3d-hi)]">
              <span aria-hidden="true" className="grid size-9 shrink-0 place-items-center rounded-lg bg-gradient-to-br from-primary-glow to-primary text-xs font-bold text-primary-foreground shadow-sm">{initials(user.name)}</span>
              <div className="min-w-0 flex-1 leading-tight">
                <p className="truncate text-[12px] font-semibold text-foreground" title={user.name} translate="no">{user.name}</p>
                <p className="mt-0.5 truncate text-[10px] text-sidebar-muted">{user.role}</p>
              </div>
              <InstallAppButton variant="icon" />
              <form action={signOut}>
                <button type="submit" aria-label="Sign out" title="Sign out" className={cn('grid size-7 place-items-center rounded-md text-sidebar-muted transition-colors hover:bg-muted hover:text-foreground', FOCUS)}>
                  <LogOut aria-hidden="true" className="size-4" />
                </button>
              </form>
            </div>
          )}
        </div>
      )}
    </aside>
  )
}
