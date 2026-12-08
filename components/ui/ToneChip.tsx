import type { ElementType, ReactNode } from 'react'
import { toneStyle } from '@/lib/ui/k3d'

/** One small coloured chip (a state: waiting, approved, rejected, paid ...). The colour is a theme token such as 'var(--success)', so it follows the theme and dark mode. */
export function ToneChip({ tone, children, nowrap = false }: { tone: string; children: ReactNode; nowrap?: boolean }) {
  return (
    <span className={`k3d-chip k3d-chip-sm cursor-default ${nowrap ? '' : 'whitespace-normal'} py-0.5 text-left [--k3d-chip-fs:0.6875rem]`} data-set="true" style={toneStyle(tone)}>
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current opacity-80" />
      {children}
    </span>
  )
}

/** A round tile with an icon in the colour of a state: the marker at the start of a list row. */
export function ToneIcon({ tone, icon: Icon }: { tone: string; icon: ElementType<{ className?: string }> }) {
  return (
    <span
      className="grid h-9 w-9 shrink-0 place-items-center rounded-full border"
      style={{ color: tone, backgroundColor: `color-mix(in oklab, ${tone} 14%, transparent)`, borderColor: `color-mix(in oklab, ${tone} 38%, transparent)` }}
      aria-hidden="true"
    >
      <Icon className="h-4 w-4" />
    </span>
  )
}
