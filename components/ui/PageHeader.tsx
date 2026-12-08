import Link from 'next/link'
import { ChevronRight, LayoutGrid, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

export interface Breadcrumb {
  label: string
  href?: string
}

interface PageHeaderProps {
  title: string
  description?: string
  breadcrumbs?: Breadcrumb[]
  actions?: React.ReactNode
  className?: string
  /** The icon on the raised tile at the start of the header (CK Desk glass header card). A neutral grid icon when not given. */
  icon?: LucideIcon
}

// UI-1: the CK Desk "glass header card" on every page (components/ui/PageHeader.tsx there): a raised icon tile, a bold title, the
// one-line description and the page buttons on the right. P3-1 kept: the breadcrumbs are a named navigation; the current page is
// marked (aria-current) and links show the keyboard focus ring.
export function PageHeader({ title, description, breadcrumbs, actions, className, icon: Icon = LayoutGrid }: PageHeaderProps) {
  return (
    <div
      className={cn(
        'k3d-card mb-4 flex flex-wrap items-center justify-between gap-3 bg-[linear-gradient(90deg,color-mix(in_oklab,var(--color-primary)_9%,var(--color-card)),var(--color-card)_70%)] px-4 py-3 sm:px-5',
        className,
      )}
    >
      <div className="flex min-w-full flex-1 items-center gap-3.5 sm:min-w-[16rem]">
        <span aria-hidden="true" className="k3d-tile !hidden !size-11 !rounded-2xl sm:!grid [&>svg]:!size-5"><Icon /></span>
        <div className="min-w-0">
          {breadcrumbs && breadcrumbs.length > 0 && (
            <nav aria-label="Breadcrumb" className="mb-0.5">
              <ol className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                {breadcrumbs.map((crumb, i) => (
                  <li key={i} className="flex items-center gap-1">
                    {i > 0 && <ChevronRight aria-hidden="true" className="h-3 w-3 shrink-0" />}
                    {crumb.href && i < breadcrumbs.length - 1 ? (
                      <Link href={crumb.href} className="rounded-sm transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]">
                        {crumb.label}
                      </Link>
                    ) : (
                      <span aria-current={i === breadcrumbs.length - 1 ? 'page' : undefined} className="font-medium text-foreground">{crumb.label}</span>
                    )}
                  </li>
                ))}
              </ol>
            </nav>
          )}
          <h1 className="text-xl font-extrabold leading-tight text-foreground [overflow-wrap:anywhere] sm:text-2xl">{title}</h1>
          {description && <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>}
        </div>
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  )
}
