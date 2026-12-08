import { CircleCheck, CircleHelp, CircleX, Clock, PowerOff, Unplug } from 'lucide-react'
// UI-1: CK Desk status badge (section 5.2): a light 50 tint, 800 text, a 200 edge, a rounded rectangle, with dark: variants; the icon and
// the word mean the badge never relies on colour alone.
import { cn } from '@/lib/utils'
import { STALE_AFTER_MINUTES, statusLabel, type Status } from '@/lib/queries/status'

type Kind = Status | 'stale'

const STYLES: Record<Kind, string> = {
  up: 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  down: 'border-red-200 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-300',
  unknown: 'border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300',
  stale: 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200',
  off: 'border-slate-300 bg-white text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300',
  // P4-L1 review I-3: a camera behind an NVR that cannot be reached — amber (unknown), never the red of offline.
  unreachable: 'border-orange-200 bg-orange-50 text-orange-800 dark:border-orange-800 dark:bg-orange-950 dark:text-orange-200',
}
const ICONS = { up: CircleCheck, down: CircleX, unknown: CircleHelp, stale: Clock, off: PowerOff, unreachable: Unplug } as const

/**
 * The status as a word and an icon, never colour alone. `stale` (only for a live result) means it has not been checked for longer than
 * the limit: it then reads "Not checked lately", with a clock icon and an explanation as hover text.
 * `plainWords` (the Device Dashboard): a device that answers its check reads "OK" and one that does not reads "NOT OK".
 */
export function StatusBadge({ status, stale = false, className, plainWords = false }: { status: Status | null | undefined; stale?: boolean; className?: string; plainWords?: boolean }) {
  const s: Status = status ?? 'unknown'
  const kind: Kind = s === 'up' && stale ? 'stale' : s
  const Icon = ICONS[kind]
  return (
    <span
      className={cn('inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-2 py-0.5 text-xs font-semibold', STYLES[kind], className)}
      title={kind === 'stale' ? `It was live, but has not been checked for more than ${STALE_AFTER_MINUTES} minutes.`
        // "recorder", not "NVR": the badge is shown to CCTV-only viewers too (P4-L1 review M-2).
        : kind === 'off' ? 'Monitoring of this recorder is switched off: it is not contacted, so its status is not known.'
        : kind === 'unreachable' ? 'The recorder this camera is on cannot be reached, so whether the camera itself works is not known.' : undefined}
    >
      <Icon aria-hidden="true" className="size-3 shrink-0" />
      {plainWords && kind === 'up' ? 'OK' : plainWords && kind === 'down' ? 'NOT OK' : statusLabel(s, stale)}
    </span>
  )
}
