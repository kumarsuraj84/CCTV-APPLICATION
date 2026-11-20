import { STATE_HELP, STATE_LABELS, STATE_TONE, type BrandingState } from '@/lib/branding/protocol'

// W-1: one state of a computer or an account, in words with a colour that is never the only signal (the label is always shown).
const TONE: Record<'ok' | 'wait' | 'bad' | 'muted', string> = {
  ok: 'border-emerald-600/40 bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200',
  wait: 'border-amber-600/40 bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-100',
  bad: 'border-red-600/40 bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-200',
  muted: 'border-border bg-muted text-muted-foreground',
}

export function StateBadge({ state }: { state: BrandingState }) {
  return (
    <span title={STATE_HELP[state]} className={`inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium ${TONE[STATE_TONE[state]]}`}>
      {STATE_LABELS[state] ?? state}
    </span>
  )
}