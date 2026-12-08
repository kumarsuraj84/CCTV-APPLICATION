import Link from 'next/link'
import type { CSSProperties, ElementType, ReactNode } from 'react'

/**
 * The one number card (copied from Citykart Desk for UI-1). Drishti: Home, Device Dashboard, Incidents, Locations.
 * Flat look (owner 7 Dec: "simple line, no shadow"): a thin grey line; only a card that needs attention (`hot`) shows its colour, on the line and the number.
 * Its colour is the "heat" of the number: neutral (blue), info, good (green), warn (amber) or bad (red), or any CSS colour. The colour tints the
 * border and the glass; there is no line on the top or the bottom. `hot` marks a card that needs attention (stronger tint and a soft glow).
 * Look: app/globals.css, k3d-stat.
 */
export type StatTone = 'neutral' | 'info' | 'good' | 'warn' | 'bad'

export const STAT_TONES: Record<StatTone, string> = {
  neutral: 'var(--color-primary)',
  info: 'var(--info)',
  good: 'var(--success)',
  warn: 'var(--warning-strong)', // Drishti: the darker amber, so a hot number stays 4.5:1 on white
  bad: 'var(--destructive)',
}

export function statToneColour(tone: StatTone | string | undefined): string {
  if (!tone) return STAT_TONES.neutral
  return (STAT_TONES as Record<string, string>)[tone] ?? tone
}

export interface StatCardProps {
  label: string
  value: ReactNode
  /** the short line under the number */
  sub?: ReactNode
  tone?: StatTone | string
  /** needs attention: stronger tint, the number takes the card colour */
  hot?: boolean
  href?: string
  onClick?: () => void
  icon?: ElementType<{ className?: string }>
  /** a thin progress bar (0 to 100) under the number */
  bar?: number
  /** a smaller card for rows of six or more, and for phones */
  compact?: boolean
  className?: string
  /** extra attributes for the label (for example data-tile) */
  labelProps?: Record<string, string>
  /** show the label under the number instead of above it */
  labelBelow?: boolean
  /** Drishti: the card is the filter in use (marked for screen readers, an inner ring) */
  current?: boolean
}

export function StatCard({ label, value, sub, tone, hot = false, href, onClick, icon: Icon, bar, compact = false, className, labelProps, labelBelow = false, current = false }: StatCardProps) {
  const colour = statToneColour(tone)
  const interactive = Boolean(href || onClick)
  const labelEl = (
    <span {...labelProps} data-stat-label className={`block truncate font-bold uppercase text-muted-foreground ${compact ? 'text-[10px] tracking-wide sm:text-[11px] sm:tracking-wider' : 'text-[11px] tracking-wider'}`}>{label}</span>
  )
  const valueEl = (
    <span data-stat-value className={`block truncate font-extrabold leading-tight tabular-nums ${compact ? 'text-xl sm:text-[1.65rem]' : 'text-2xl sm:text-[1.9rem]'} ${hot ? '' : 'text-foreground'}`}
      style={hot ? { color: colour } : undefined}>{value}</span>
  )
  const body = (
    <>
      <span data-stat-row className="flex items-start justify-between gap-2">
        <span data-stat-main className="min-w-0">
          {!labelBelow && labelEl}
          {valueEl}
          {labelBelow && labelEl}
        </span>
        {Icon && (
          <span data-stat-icon className="hidden h-9 w-9 shrink-0 place-items-center rounded-xl sm:grid" style={hot ? { color: colour, backgroundColor: `color-mix(in oklab, ${colour} 14%, transparent)` } : { color: 'var(--color-muted-foreground)', backgroundColor: 'var(--color-muted)' }} aria-hidden="true">
            <Icon className="h-[18px] w-[18px]" />
          </span>
        )}
      </span>
      {bar !== undefined && (
        <span data-stat-bar className="mt-1 block h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden="true">
          <span className="block h-full rounded-full" style={{ width: `${Math.max(0, Math.min(100, bar))}%`, backgroundColor: colour }} />
        </span>
      )}
      {sub != null && sub !== '' && <span data-stat-sub className="block truncate text-xs leading-snug text-muted-foreground">{sub}</span>}
    </>
  )
  const cls = `k3d-stat ${compact ? '!px-2.5 !py-2 sm:!px-4 sm:!py-3' : ''} ${current ? 'ring-2 ring-inset ring-primary/60' : ''} ${className ?? ''}`
  const style = { '--tone': colour } as CSSProperties
  // in a one-line strip the short line under the number is hidden, so it is kept as the hover text
  const hint = typeof sub === 'string' && sub ? `${label}: ${sub}` : undefined
  const common = { className: cls, style, title: hint, 'data-heat': hot ? 'hot' : undefined, 'data-interactive': interactive ? 'true' : undefined, 'aria-current': current ? ('true' as const) : undefined } as const
  if (href) return <Link href={href} {...common}>{body}</Link>
  if (onClick) return <button type="button" onClick={onClick} {...common}>{body}</button>
  return <div {...common}>{body}</div>
}
