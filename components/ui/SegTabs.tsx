// The raised tab bar (k3d-seg) with a count badge on a tab; copied from Citykart Desk for UI-1 (soft 3D kit, app/globals.css).

export function SegTabs<T extends string>({ tabs, active, onChange, label }: {
  tabs: readonly { id: T; label: string; badge?: number }[]
  active: T
  onChange: (id: T) => void
  /** what the bar is, read out by a screen reader ("Project sections") */
  label: string
}) {
  return (
    <nav className="k3d-seg" role="tablist" aria-label={label}>
      {tabs.map((tab) => {
        const isActive = active === tab.id
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onChange(tab.id)}
            className="k3d-seg-item"
          >
            {tab.label}
            {tab.badge != null && (
              <span
                className={`rounded-full px-2 py-0.5 text-xs font-bold leading-none ${
                  isActive ? 'bg-primary text-primary-foreground' : 'bg-card text-muted-foreground'
                }`}
              >
                {tab.badge}
              </span>
            )}
          </button>
        )
      })}
    </nav>
  )
}
