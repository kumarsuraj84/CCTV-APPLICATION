import { CircleCheck, CircleHelp, CircleX, Clock, Link2, Wrench } from 'lucide-react'
import { cn } from '@/lib/utils'
import { STATE_WORDS, type DisplayState } from '@/lib/central/types'

// M-1: a central monitoring state as a word and an icon, never colour alone. "Suppressed" is UNKNOWN caused by a parent (shown with a
// link icon and its own word so it is not mistaken for "never checked").
const STYLES: Record<DisplayState | 'suppressed', string> = {
  ok: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  not_ok: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300',
  unknown: 'bg-muted text-muted-foreground',
  stale: 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200',
  maintenance: 'bg-sky-100 text-sky-900 dark:bg-sky-950 dark:text-sky-200',
  suppressed: 'bg-[var(--warning-soft)] text-[var(--on-warning-soft)]',
}
const ICONS = { ok: CircleCheck, not_ok: CircleX, unknown: CircleHelp, stale: Clock, maintenance: Wrench, suppressed: Link2 } as const
const TITLES: Partial<Record<DisplayState | 'suppressed', string>> = {
  unknown: 'No evidence: never checked, the agent is not checking in, or the check cannot run.',
  stale: 'The last evidence is older than the check allows: the state shown is not current.',
  maintenance: 'Inside an approved maintenance window: alerts are held; the state is still recorded.',
  suppressed: 'Not known because a device it depends on is NOT OK: see the root cause.',
}

export function CentralStateBadge({ state, suppressed = false, className }: { state: DisplayState; suppressed?: boolean; className?: string }) {
  const kind = suppressed && state === 'unknown' ? 'suppressed' : state
  const Icon = ICONS[kind]
  return (
    <span title={TITLES[kind]} className={cn('inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', STYLES[kind], className)}>
      <Icon aria-hidden="true" className="size-3 shrink-0" />
      {kind === 'suppressed' ? 'UNKNOWN (parent)' : STATE_WORDS[state]}
    </span>
  )
}
