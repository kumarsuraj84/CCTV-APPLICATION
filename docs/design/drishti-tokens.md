# CityKart Drishti — design tokens and measured contrast (UI-1, Citykart Desk look)

Rewritten 17 Dec 2026 by work package UI-1. It replaces the P3-0 table (CityKart Asset Management tokens). The tokens live in the
first `:root` block of `app/globals.css` (one light theme, "Citykart Harmony - Blue" from Citykart Desk); Drishti keeps its own token
names, redefined from that palette. See `docs/design/CKDESK-LOOK.md` for what was taken from CK Desk and what was kept.

How the numbers were produced: `lib/design/contrast.ts` (hex and OKLCH to sRGB as browsers do, WCAG 2.x ratio) run on the real
`app/globals.css` on 17 Dec 2026. `tests/unit/field-contrast.test.ts` runs the same computation and fails if a field-edge, focus,
placeholder or text pair drops below its threshold (20 checks, all passing).

## 1. Contrast of the token pairs

| Pair | Foreground | On | Ratio | Needed |
|---|---|---|---|---|
| Field edge at rest | `--field-border` (= `--input`) #76818F | `--field` / `--card` #FFFFFF | **3.94:1** | 3:1 |
| Field edge at rest | `--field-border` #76818F | `--background` #F3F5F8 (page canvas) | **3.61:1** | 3:1 |
| Field edge at rest | `--field-border` #76818F | `--muted` #EEF1F5 | **3.48:1** | 3:1 |
| Field edge at rest | `--field-border` #76818F | `--field-readonly` #F7F9FB | **3.73:1** | 3:1 |
| Field edge at rest | `--field-border` #76818F | `--field-disabled` #EEF1F5 | **3.48:1** | 3:1 |
| Field edge on hover | `--field-border-hover` #54657A | `--field` #FFFFFF | **5.99:1** | 3:1 |
| Field edge on hover | `--field-border-hover` #54657A | `--muted` #EEF1F5 | **5.29:1** | 3:1 |
| Focus ring (2 px solid) | `--ring` #1A4D8F | `--field` #FFFFFF | **8.39:1** | 3:1 |
| Focus ring | `--ring` #1A4D8F | `--background` #F3F5F8 | **7.68:1** | 3:1 |
| Focus ring | `--ring` #1A4D8F | `--muted` #EEF1F5 | **7.41:1** | 3:1 |
| Placeholder | `--field-placeholder` #576574 | `--field` #FFFFFF | **5.98:1** | 4.5:1 |
| Disabled field text | `--field-disabled-foreground` #5E6B7B | `--field-disabled` #EEF1F5 | **4.80:1** | 4.5:1 |
| Body text | `--foreground` #17202B | `--background` #F3F5F8 | **15.05:1** | 4.5:1 |
| Body text | `--foreground` #17202B | `--card` #FFFFFF | **16.43:1** | 4.5:1 |
| Secondary text | `--muted-foreground` #5E6B7B | `--card` #FFFFFF | **5.43:1** | 4.5:1 |
| Secondary text | `--muted-foreground` #5E6B7B | `--background` #F3F5F8 | **4.97:1** | 4.5:1 |
| Secondary text | `--muted-foreground` #5E6B7B | `--muted` #EEF1F5 | **4.80:1** | 4.5:1 |
| Primary as text / link | `--primary` #1A4D8F | `--background` #F3F5F8 | **7.68:1** | 4.5:1 |
| Primary button text | `--primary-foreground` #FFFFFF | `--primary` #1A4D8F | **8.39:1** | 4.5:1 |
| Active nav item / secondary | `--sidebar-accent-foreground` #163F75 | `--sidebar-accent` #EBF3FC | **9.37:1** | 4.5:1 |
| Error text | `--destructive` #C93535 | `--card` #FFFFFF | **5.19:1** | 4.5:1 |
| Error button | `--destructive-foreground` #FFFFFF | `--destructive` #C93535 | **5.19:1** | 4.5:1 |
| Error notice | `--on-destructive-soft` #9E2A2A | `--destructive-soft` #FBEAEA | **6.41:1** | 4.5:1 |
| Good text | `--success` #1A8050 | `--card` #FFFFFF | **4.94:1** | 4.5:1 |
| Good button | `--success-foreground` #FFFFFF | `--success` #1A8050 | **4.94:1** | 4.5:1 |
| Good notice | `--on-success-soft` #13613C | `--success-soft` #E5F3EB | **6.55:1** | 4.5:1 |
| Warning button | `--warning-foreground` #1F1503 | `--warning` #B07B18 | **4.88:1** | 4.5:1 |
| Warning text / "hot" number | `--warning-strong` #8A5F12 | `--card` #FFFFFF | **5.64:1** | 4.5:1 |
| Warning notice | `--on-warning-soft` #7A5410 | `--warning-soft` #FBF1DC | **6.03:1** | 4.5:1 |
| Information text | `--info` #2260A8 | `--card` #FFFFFF | **6.35:1** | 4.5:1 |
| Information button | `--info-foreground` #FFFFFF | `--info` #2260A8 | **6.35:1** | 4.5:1 |
| Information notice | `--on-info-soft` #1A4D86 | `--info-soft` #E6EFF9 | **7.38:1** | 4.5:1 |

Differences from CK Desk, on purpose: the field edge (CK Desk #E3E9F0, about 1.2:1 on white, fails 3:1), `--muted-foreground`
(CK Desk #637080 is 4.4:1 on `--muted`), and `--warning-foreground` (CK Desk's white on #B07B18 is 3.7:1). The card line `--border`
stays CK Desk's #E3E9F0: it marks a card edge, not a control, so 3:1 does not apply.

## 2. Status colours never stand alone

Status badges (`components/monitor/StatusBadge.tsx`, `components/central/StateBadge.tsx`) use the CK Desk 50/800/200 style (light tint,
dark text, edge) and always carry an icon and a word ("Live", "Offline", "NOT OK", "STALE"...). Number cards (`StatCard`) colour a
figure only together with its label.

## 3. Other CK Desk themes (not shipped)

Measured with the CK Desk theme values over the Drishti tokens (Drishti's field tokens kept):

| Theme | Secondary text on `--muted` | Secondary text on `--background` | Field edge on `--muted` | Result |
|---|---|---|---|---|
| Petrol | 4.21:1 | 4.42:1 | 3.47:1 | fails 4.5:1 |
| Bordeaux | 4.25:1 | 4.71:1 | 3.30:1 | fails 4.5:1 |
| Slate | 4.20:1 | 4.37:1 | 3.50:1 | fails 4.5:1 |
| Pastel | 4.52:1 | 4.52:1 | 3.24:1 | passes, barely |
| Synthwave (dark) | not measured | | | needs a full dark set of the Drishti field, soft, strong and dot tokens |

The brief ships all six themes only if each one passes, so only Blue ships; there is no theme switcher and no `data-theme`.
