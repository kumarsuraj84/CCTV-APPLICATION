import Link from 'next/link'
import { LogOut, ShieldCheck } from 'lucide-react'
import { mobileNavFor, moreNavFor, navFor, type Role } from '@/lib/nav'
import type { Capabilities } from '@/lib/auth/capabilities'
import { signOut } from '@/lib/actions/auth'
import { ROLE_LABELS } from '@/lib/admin/roles'
import { BrandLogo } from './BrandLogo'
import { MobileNav } from './MobileNav'
import { NewVersionBanner } from './NewVersionBanner'
import { Sidebar } from './Sidebar'

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).map((n) => n[0]).join('').toUpperCase().slice(0, 2) || '?'
}

// Header icon buttons on the dark bar (CK Desk section 6): white text on the deep brand gradient, a solid white focus ring.
const BAR_BTN =
  'inline-flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium text-white/85 transition-colors hover:bg-white/10 hover:text-white ' +
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white'

// The links follow the person's capabilities (P2-2; lib/nav.ts). Only plain item data goes to the client components.
// UI-1 (CK Desk look): a dark gradient top bar across the whole width with the Drishti logo on a white chip (the full logo from md, the
// compact mark on a phone), the person's name and role, Security and Sign out; below it the 200 px white sidebar (collapsible to a 64 px
// rail) and the page; on a phone and tablet a bottom bar with a Menu drawer. Drishti has no global search, so that space stays empty.
export function AppShell({ profile, children }: { profile: { full_name: string; role: Role; capabilities: Capabilities }; children: React.ReactNode }) {
  const viewer = { role: profile.role, capabilities: profile.capabilities }
  const role = ROLE_LABELS[profile.role]
  return (
    // Grows with the page (not fixed to one screen): the header and the sidebar are sticky, so they stay in view down a long page.
    <div className="flex min-h-screen flex-col">
      <a href="#main" className="sr-only z-50 rounded-md bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground focus:not-sr-only focus:fixed focus:top-2 focus:left-2">Skip to the page</a>
      <NewVersionBanner />
      <header className="sticky top-0 z-40 flex h-16 shrink-0 items-center gap-2 border-b border-black/10 bg-[image:var(--gradient-nav)] px-2 sm:gap-4 sm:px-4">
        <Link href="/home" className="flex shrink-0 items-center rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white lg:w-[184px]">
          <span className="hidden rounded-lg bg-white px-2 py-1 shadow-sm md:inline-flex">
            <BrandLogo priority className="w-[96px]" sizes="96px" />
          </span>
          <span className="inline-flex rounded-lg bg-white p-1 shadow-sm md:hidden">
            <BrandLogo variant="mark" className="h-8" />
          </span>
        </Link>
        <div className="min-w-0 flex-1" />
        <div className="ml-auto flex min-w-0 items-center gap-1">
          <Link href="/account/security" className={BAR_BTN}>
            <ShieldCheck aria-hidden="true" className="size-4" />
            <span className="sr-only sm:not-sr-only">Security</span>
          </Link>
          <form action={signOut}>
            <button type="submit" className={BAR_BTN}>
              <LogOut aria-hidden="true" className="size-4" />
              <span className="sr-only sm:not-sr-only">Sign out</span>
            </button>
          </form>
          <div aria-hidden="true" className="mx-1 h-5 w-px bg-white/15" />
          <div className="flex min-w-0 items-center gap-2 pr-1 pl-1">
            <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-full bg-gradient-to-br from-primary-glow to-primary text-[11px] font-bold text-primary-foreground shadow-sm ring-1 ring-white/30">
              {initials(profile.full_name)}
            </span>
            <div className="flex min-w-0 flex-col leading-tight">
              <span className="hidden max-w-[16rem] truncate text-[12px] font-semibold text-white sm:block" translate="no">{profile.full_name}</span>
              <span className="text-[10px] text-white/70">{role}</span>
            </div>
          </div>
        </div>
      </header>
      <div className="flex flex-1">
        <Sidebar items={navFor(viewer)} user={{ name: profile.full_name, role }} />
        <main id="main" tabIndex={-1} className="mx-auto w-full min-w-0 max-w-[100rem] flex-1 px-4 py-4 pb-24 outline-none sm:px-6 sm:py-5 lg:pb-6">{children}</main>
      </div>
      <MobileNav items={mobileNavFor(viewer)} more={moreNavFor(viewer)} />
    </div>
  )
}
