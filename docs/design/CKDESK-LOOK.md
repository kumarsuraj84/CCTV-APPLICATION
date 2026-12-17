# CityKart Drishti in the Citykart Desk look (UI-1)

Work package UI-1 (owner request 8 Dec 2026: "implement the CK Desk design in this app also"), branch `feat/drishti-release-2`.
Source of truth: the Citykart Desk code on its main branch (commit 9501d74, read only) and its guide
`docs/CKDESK-UI-DESIGN-GUIDE-FOR-OTHER-AI.md`; where they differ, the code wins (the "soft 3D" k3d kit came after the guide).
Status wording: locally functional, checked on the local demo estate only. Not production ready, not reviewed by the owner yet.

## 1. Taken from CK Desk

| Area | What | Where in Drishti |
|---|---|---|
| Tokens | The "Citykart Harmony - Blue" palette: canvas #F3F5F8, text #17202B, primary #1A4D8F, glow #2E6FE6, card line #E3E9F0, status #1A8050 / #B07B18 / #C93535 / #2260A8, shadows, the header gradient (`--gradient-nav`) | `app/globals.css` `:root` |
| Soft 3D kit | `k3d-btn`, `k3d-btn-soft`, `k3d-chip`, `k3d-field`, `k3d-dialog` (+ `-head`, `-foot`), `k3d-tile`, `k3d-iconbtn`, `k3d-label`, `k3d-menu`, `k3d-card`, `k3d-seg` / `k3d-seg-item`, `k3d-stat`, `k3d-strip`, `k3d-service`, `k3d-plain`; also `chip-3d`, `chip`, `card-soft`, `nav-active`, the darker table heading rule | `app/globals.css` |
| Shell | Dark gradient top bar `h-16`, logo on a white rounded chip, account items on the bar; 200 px white sidebar collapsible to a 64 px rail (kept in `localStorage` `drishti-nav-collapsed`, folded sections in `drishti-nav`), uppercase collapsible section headings, the CK Desk active item (tint, thin primary edge, bold icon), user card at the foot; below `lg` a bottom bar with a **Menu** drawer (260 px, left) | `components/layout/{AppShell,Sidebar,MobileNav}.tsx` |
| Components | Glass header card on every page (`PageHeader`, icon tile), `StatCard` (one number card / one-line number strip), `SegTabs`, `ToneChip` + `lib/ui/k3d.ts`, `ModalFrame` + `useModalA11y` (CK Desk's auto-refresh pause removed), `EmptyState` (tile on tokens, not CK Desk's fixed indigo) | `components/ui/*` |
| Status badges | CK Desk's status colour logic (light 50 tint, 800 text, 200 edge, small rounded rectangle) with Drishti's own monitoring states and `dark:` variants | `components/monitor/StatusBadge.tsx`, `components/central/StateBadge.tsx` |
| Install as an app | `app/manifest.ts`, `lib/install/install-mode.ts`, `lib/install/install-offer.ts`, the "Install" button (sign-in page, sidebar footer, phone Menu drawer) | see section 4 |

## 2. Kept from Drishti, and why

- **Visible form fields** (owner requirement 22 Oct): CK Desk's field edge is the faint #E3E9F0. Drishti keeps `--field-border` / `--input`
  at oklch(0.60 0.025 255) (at least 3:1 on every surface), the solid 2 px focus ring and the full-strength placeholder; the copied
  `k3d-field` and `k3d-btn-soft` use that edge. `tests/unit/field-contrast.test.ts` guards it.
- `--muted-foreground` is #5E6B7B instead of CK Desk's #637080 so labels stay at least 4.5:1 on `--muted`.
- `--warning-foreground` is a dark brown, not CK Desk's white (white on #B07B18 is 3.7:1). A "hot" amber number uses `--warning-strong`.
- The logo: Drishti's own files, never recoloured or redrawn; the white chip is around the picture, never on it (`BrandLogo` refuses
  plate classes). Full logo from `md`, the compact mark on a phone.
- Navigation, capability gating and groups (Overview, CCTV Monitoring, Device Monitoring, Admin) from `lib/nav.ts`, unchanged.
- The page grows with its content (sticky bar and sidebar) instead of CK Desk's fixed-height scrolling main, so long pages print and
  capture whole.
- Live video, playback and canvas surfaces keep their own dark backgrounds.
- Data, queries, actions, permissions and migrations: unchanged (UI only).

## 3. Not copied

CK Desk's global search (Drishti has no search backend: the space in the bar is left empty), notification and approval bells, pop-up
cards, version banner (Drishti has its own), health banner, trial banner, auto refresh, RUM, bot shield, sticky-table script, report
tables (Excel-like, CK Desk specific), `.request-bright`, the draggable bot, the CK Desk theme switcher (see section 5).

## 4. Install as an app

As in CK Desk: no store, no APK and no app updates; the installed app always shows the live site; no service worker and no push.
Chrome and Edge (PC and Android) offer installing (`beforeinstallprompt`, kept once per page); the button opens the browser's own
install box. iPhone and iPad: Apple lets no site install itself, the button explains "Share, then Add to Home Screen". Other Android
browsers: the browser-menu steps. Inside the installed app, or a browser that cannot install: nothing is shown.
Icons are made from the owner's own mark (`public/brand/citykart-drishti-mark-512.png`) by `scripts/make-app-icons.mjs` (sharp, already
installed with Next.js): 192 and 512 unchanged in shape, the maskable 512 and the Apple 180 icon only padded on white.
`proxy.ts` lets exactly `/manifest.webmanifest` through without sign-in (the icons are top-level PNGs, already public).

**Installing needs HTTPS or localhost.** On the CityKart server it works only once the web host name has its certificate
(`docs/drishti/runbooks/install-citykart.md`, D0). Checked locally: `/manifest.webmanifest` answers 200 (`application/manifest+json`)
without sign-in and the four icon files load; the page head carries the manifest link, theme colour and the iPhone tags. The Browser
pane used for checking does not offer installing, so the button itself and Chrome's installability panel were **not** checked;
**not tested on a real phone** (iPhone or Android).

## 5. Themes

Only the default **Blue** theme ships. CK Desk's five other themes (Petrol, Bordeaux, Slate, Pastel, Synthwave dark) were not shipped:
see `docs/design/drishti-tokens.md` section "Other CK Desk themes" for the measured failures; Synthwave would also need a full dark set
of the Drishti field, soft, strong and dot tokens and a review of every hard-coded light tint.

## 6. Known gaps

- Pages were moved through the shared components and a sweep (header card with an icon on every page, number strips on the dashboard
  screens, k3d tab row on the Device Dashboard, bold section titles); screens with their own hand-made buttons and notices still use the
  older classes in places (they are on the new tokens, so the colours match).
- The phone Menu drawer appears only when a person has pages beyond the bottom bar, so a person with only those pages has no install
  entry on a phone (the sign-in page still has it).
- The Device Dashboard is wider than a 390 px phone screen (page 433 px wide); this was already so before UI-1 (the 0129dc7 showcase
  capture reports the same), as were Maintenance windows and Endpoints there. Not fixed in UI-1.
- Screenshots: `docs/drishti/showcase/ckdesk-look/{desktop-1920,desktop-1366,desktop-1024,mobile-390}/` (demo estate in the
  showcase demo organisation, monitoring stopped, so most figures read "not checked lately"): 01 sign-in, 03 Home, 04 Locations,
  05 a Location, 11 Device Dashboard, 12 Incidents, 27 Users, 42 Security, 48 the "Add to group" dialog, and 49 the phone Menu
  (390 only). The install entry is absent in them because headless Edge never offers installing.
