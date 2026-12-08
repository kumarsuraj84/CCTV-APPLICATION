import type { LucideIcon } from 'lucide-react'

interface EmptyStateProps {
  icon: LucideIcon
  title: string
  description?: string
  action?: React.ReactNode
}

// UI-1: CK Desk's empty state (section 7.10) with the tile on the theme tokens (bg-primary/10, text-primary), not CK Desk's fixed indigo.
export function EmptyState({ icon: Icon, title, description, action }: EmptyStateProps) {
  return (
    <div className="flex flex-col items-center gap-2.5 px-4 py-8 text-center">
      <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary/10">
        <Icon aria-hidden="true" className="h-5 w-5 text-primary" />
      </div>
      <div className="space-y-1">
        <p className="text-[13px] font-semibold text-foreground">{title}</p>
        {description && <p className="text-[12px] leading-relaxed text-muted-foreground">{description}</p>}
      </div>
      {action && <div className="mt-1">{action}</div>}
    </div>
  )
}
