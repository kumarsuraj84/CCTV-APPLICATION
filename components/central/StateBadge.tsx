import { CircleCheck, CircleHelp, CircleX, Clock, Link2, Wrench } from 'lucide-react'
// UI-1: CK Desk status badge (section 5.2): a light 50 tint, 800 text, a 200 edge, a rounded rectangle, with dark: variants; the icon and
// the word mean the badge never relies on colour alone.
import { cn } from '@/lib/utils'
import { STATE_WORDS, type DisplayState } from '@/lib/central/types'

// M-1: a central monitoring state as a word and an icon, never colour alone. "Suppressed" is UNKNOWN caused by a parent (shown with a
// link icon and its own word so it is not mistaken for "never checked").
const STYLES: Record<DisplayState | 'suppressed', string> = {
  ok: 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  not_ok: 'border-red-200 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-300',
  unknown: 'border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300',
  stale: 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200',
  maintenance: 'border-sky-200 bg-sky-50 text-sky-900 dark:border-sky-800 dark:bg-sky-950 dark:text-sky-200',
  suppressed: 'border-orange-200 bg-orange-50 text-orange-800 dark:border-orange-800 dark:bg-orange-950 dark:text-orange-200',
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
    <span title={TITLES[kind]} className={cn('inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-2 py-0.5 text-xs font-semibold', STYLES[kind], className)}>
      <Icon aria-hidden="true" className="size-3 shrink-0" />
      {kind === 'suppressed' ? 'UNKNOWN (parent)' : STATE_WORDS[state]}
    </span>
  )
}
