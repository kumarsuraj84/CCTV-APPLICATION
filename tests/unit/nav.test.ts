import { describe, expect, it } from 'vitest'
import { ROLES, type Role } from '@/lib/admin/roles'
import { ICONS } from '@/components/layout/icons'
import { type Capabilities, type Capability, type ScopeSummary } from '@/lib/auth/capabilities'
import { homeSections, mobileNavFor, NAV, navFor } from '@/lib/nav'

// P2-2 (directive AC-1/AC-8, brief item 6): navigation follows capabilities, not roles. Roles only add the administrative authority that
// the admin pages need on top of their admin.* capability. Hiding a link is not a security control: every page and action checks again.

const ORG: ScopeSummary = { organization: true, locations: [], cameras: [], assets: [] }
const AT_ONE: ScopeSummary = { organization: false, locations: ['00000000-0000-4000-8000-000000000001'], cameras: [], assets: [] }
const caps = (list: Capability[], scope: ScopeSummary = AT_ONE): Capabilities => ({ failed: false, grants: Object.fromEntries(list.map((c) => [c, scope])) })
const NONE = caps([])
const hrefs = (role: Role, c: Capabilities) => navFor({ role, capabilities: c }).map((i) => i.href)

describe('navigation by capability', () => {
  it('a person with nothing assigned sees only Home, whatever their role', () => {
    for (const role of ROLES) expect(hrefs(role, NONE), role).toEqual(['/home'])
  })

  it('cctv.live shows Live, Locations and Groups; not Playback or Devices', () => {
    expect(hrefs('user', caps(['cctv.live']))).toEqual(['/home', '/locations', '/live', '/groups'])
  })

  it('cctv.playback shows Playback, Locations and Groups; not Live', () => {
    expect(hrefs('user', caps(['cctv.playback']))).toEqual(['/home', '/locations', '/playback', '/groups'])
  })

  it('cctv.export alone shows Locations and Groups (it is a CCTV capability) but neither Live nor Playback', () => {
    expect(hrefs('user', caps(['cctv.export']))).toEqual(['/home', '/locations', '/groups'])
  })

  // E-1: the IT view also shows Endpoints (the enrolled Windows PCs), under Device Monitoring.
  // W-1: and the wallpaper / screensaver status (scope-checked as the person in the database).
  it('the IT view shows Devices, Endpoints, Wallpaper and screensaver and Locations, never the CCTV pages', () => {
    expect(hrefs('user', caps(['it.inventory.view']))).toEqual(['/home', '/locations', '/devices', '/devices/incidents', '/devices/availability', '/devices/maintenance', '/admin/endpoints', '/admin/branding'])
    expect(hrefs('user', caps(['it.monitoring.view']))).toEqual(['/home', '/locations', '/devices', '/devices/incidents', '/devices/availability', '/devices/maintenance', '/admin/endpoints', '/admin/branding'])
    expect(hrefs('operator', caps(['it.monitoring.operate']))).toEqual(['/home', '/locations'])
  })

  // P2-5c-2 brief item 4 replaces "a Wi-Fi grant shows Locations only": wifi.inventory.view now has its screen, the Wi-Fi inventory.
  it('a Wi-Fi grant shows Locations and the Wi-Fi inventory; no other capability shows the Wi-Fi inventory', () => {
    expect(hrefs('user', caps(['wifi.inventory.view']))).toEqual(['/home', '/locations', '/locations/wifi'])
    expect(NAV.find((i) => i.href === '/locations/wifi')?.label).toBe('Wi-Fi inventory')
    expect(hrefs('user', caps(['wifi.config.view_redacted']))).toEqual(['/home', '/locations'])
    expect(hrefs('admin', caps(['it.inventory.view', 'admin.inventory'], ORG))).not.toContain('/locations/wifi')
  })

  it('administrative capabilities show admin pages only together with an administrative role, and never data pages', () => {
    const adminSet = caps(['admin.users', 'admin.access', 'admin.inventory'], ORG)
    expect(hrefs('admin', adminSet)).toEqual(['/home', '/admin/users', '/admin/access-review', '/admin/monitoring', '/admin/locations', '/admin/nvrs/new', '/admin/regions', '/admin/assets', '/admin/devices', '/devices/setup', '/admin/import'])
    // P5.4 brief item 3 (replaces "a super administrator sees exactly the administrator's list"): the Health page is for super
    // administrators only, next to Monitoring.
    expect(hrefs('platform_owner', adminSet)).toEqual(['/home', '/admin/users', '/admin/access-review', '/admin/monitoring', '/admin/health', '/admin/locations', '/admin/nvrs/new', '/admin/regions', '/admin/assets', '/admin/devices', '/devices/setup', '/admin/import'])
    for (const role of ['user', 'operator', 'manager'] as const) expect(hrefs(role, adminSet), role).toEqual(['/home'])
  })

  it('each admin page needs its own capability, organisation-wide', () => {
    expect(hrefs('admin', caps(['admin.users'], ORG))).toEqual(['/home', '/admin/users'])
    expect(hrefs('admin', caps(['admin.inventory'], ORG))).toEqual(['/home', '/admin/monitoring', '/admin/locations', '/admin/nvrs/new', '/admin/regions', '/admin/assets', '/admin/devices', '/devices/setup', '/admin/import'])
    // P2-3 review: "Access review" for admin.access (the editor itself is reached from Users).
    expect(hrefs('admin', caps(['admin.access'], ORG))).toEqual(['/home', '/admin/access-review'])
    expect(NAV.find((i) => i.href === '/admin/access-review')?.label).toBe('Access review')
    // P2-5c-1: the administration screens for the hierarchy, NVRs and assets (ruling T-1: "Location", never "Store").
    expect(NAV.find((i) => i.href === '/locations')?.label).toBe('Locations')
    expect(NAV.map((i) => i.label).filter((l) => /store/i.test(l))).toEqual([])
    expect(NAV.map((i) => i.href).filter((h) => /stores/.test(h))).toEqual([])
    expect(['/admin/locations', '/admin/regions', '/admin/assets'].map((h) => NAV.find((i) => i.href === h)?.label)).toEqual(['Locations and NVRs', 'Regions and clusters', 'Assets'])
    // An administrator role with no admin.* capability sees no admin page (P2-2 rule: role AND capability).
    expect(hrefs('admin', caps(['cctv.live'], ORG))).toEqual(['/home', '/locations', '/live', '/groups'])
    // P5.4 brief item 5: the audit page needs admin.audit.read organisation-wide; Health needs the super administrator role.
    expect(hrefs('admin', caps(['admin.audit.read'], ORG))).toEqual(['/home', '/admin/audit'])
    expect(hrefs('admin', caps(['admin.audit.read'], AT_ONE))).toEqual(['/home'])
    expect(hrefs('platform_owner', caps(['admin.audit.read'], ORG))).toEqual(['/home', '/admin/health', '/admin/audit'])
    expect(NAV.find((i) => i.href === '/admin/health')?.label).toBe('Health')
    expect(NAV.find((i) => i.href === '/admin/audit')?.label).toBe('Audit log')
  })

  it('the old role rules are gone: a manager or admin role alone opens nothing', () => {
    expect(hrefs('manager', NONE)).toEqual(['/home'])
    expect(hrefs('admin', NONE)).toEqual(['/home'])
  })

  it('a summary that could not be read shows Home only', () => {
    expect(hrefs('admin', { failed: true, grants: {} })).toEqual(['/home'])
  })

  it('every item has an icon that exists, and items carry only data (they go to a client component)', () => {
    for (const item of NAV) {
      expect(ICONS[item.icon]).toBeDefined()
      expect(JSON.parse(JSON.stringify(item))).toEqual(item)
    }
  })

  it('Live and Playback keep their own icons; Playback is not on the small mobile bar', () => {
    expect(NAV.find((i) => i.href === '/live')?.icon).toBe('video')
    expect(NAV.find((i) => i.href === '/playback')?.icon).toBe('history')
    expect(NAV.find((i) => i.href === '/playback')?.mobile).toBeUndefined()
  })
})

// P2-2 brief items 4 and 6: the home page has a CCTV section and an IT section, each only with its capability, and a clear state
// when nothing is assigned.
describe('home sections', () => {
  it('nothing assigned (any role): the "Nothing is assigned" state, no sections, no Check now', () => {
    for (const role of ROLES) {
      expect(homeSections({ role, capabilities: NONE }), role).toEqual({ state: 'nothing', cctv: false, it: false, checkNow: false, adminPages: false })
    }
  })
  it('an unreadable summary says so, instead of "nothing assigned"', () => {
    expect(homeSections({ role: 'admin', capabilities: { failed: true, grants: {} } }).state).toBe('unreadable')
  })
  it('CCTV only: the camera section, never the IT one', () => {
    for (const cap of ['cctv.live', 'cctv.playback', 'cctv.export'] as const) {
      expect(homeSections({ role: 'user', capabilities: caps([cap]) })).toEqual({ state: 'ok', cctv: true, it: false, checkNow: false, adminPages: false })
    }
  })
  it('IT view only: the IT section; it.monitoring.operate adds Check now', () => {
    expect(homeSections({ role: 'user', capabilities: caps(['it.inventory.view']) })).toEqual({ state: 'ok', cctv: false, it: true, checkNow: false, adminPages: false })
    expect(homeSections({ role: 'user', capabilities: caps(['it.monitoring.view', 'it.monitoring.operate']) })).toMatchObject({ it: true, checkNow: true })
    // Operate without a view: the button, and the state says nothing to show beyond it.
    expect(homeSections({ role: 'operator', capabilities: caps(['it.monitoring.operate']) })).toEqual({ state: 'nothing', cctv: false, it: false, checkNow: true, adminPages: false })
  })
  // P2-2 fix M-5: the button follows the service rule (organisation or a whole location), so an asset-only grant shows no dead button.
  it('Check now is not offered for an asset-only it.monitoring.operate grant', () => {
    const assetOnly: Capabilities = { failed: false, grants: { 'it.monitoring.operate': { organization: false, locations: [], cameras: [], assets: ['a1'] }, 'it.monitoring.view': AT_ONE } }
    expect(homeSections({ role: 'operator', capabilities: assetOnly }).checkNow).toBe(false)
    expect(homeSections({ role: 'operator', capabilities: caps(['it.monitoring.operate'], ORG) }).checkNow).toBe(true)
  })

  it('administrative capabilities alone: nothing to monitor, but the admin pages are pointed to', () => {
    expect(homeSections({ role: 'admin', capabilities: caps(['admin.users'], ORG) })).toEqual({ state: 'nothing', cctv: false, it: false, checkNow: false, adminPages: true })
  })
})

describe('mobile navigation', () => {
  it('shows the small-bar pages the person may use, from the same list as the sidebar', () => {
    const everything = caps(['cctv.live', 'cctv.playback', 'it.inventory.view'], ORG)
    expect(mobileNavFor({ role: 'user', capabilities: everything }).map((i) => i.href)).toEqual(['/home', '/locations', '/devices', '/live'])
    expect(mobileNavFor({ role: 'user', capabilities: caps(['cctv.playback']) }).map((i) => i.href)).toEqual(['/home', '/locations'])
    expect(mobileNavFor({ role: 'admin', capabilities: NONE }).map((i) => i.href)).toEqual(['/home'])
  })

  it('has the two sections the owner asked for, with their pages', () => {
    const names = (group: string) => NAV.filter((i) => i.group === group).map((i) => `${i.label} ${i.href}`)
    expect(names('CCTV Monitoring')).toEqual(['Camera Live /live', 'Camera Playback /playback', 'Camera Grouping /groups', 'Add NVR /admin/nvrs/new'])
    expect(names('Device Monitoring')).toEqual(['Device Dashboard /devices', 'Incidents /devices/incidents', 'Availability /devices/availability', 'Maintenance windows /devices/maintenance', 'Endpoints /admin/endpoints', 'Wallpaper and screensaver /admin/branding', 'Fleet changes /admin/fleet', 'Wi-Fi inventory /locations/wifi', 'Add Device /admin/devices', 'Checks and dependencies /devices/setup'])
    // W-1: the branding page is a viewing page too (status with the IT view); camera access never shows it; publishing on it needs an
    // administrative role and admin.inventory (checked again by the action and the database).
    expect(NAV.find((i) => i.href === '/admin/branding')?.needs).toEqual({ anyOf: ['it.inventory.view', 'it.monitoring.view'] })
    expect(NAV.find((i) => i.href === '/admin/branding')?.icon).toBe('image')
    expect(hrefs('user', caps(['cctv.live', 'cctv.playback', 'cctv.export'], ORG))).not.toContain('/admin/branding')
    expect(hrefs('admin', caps(['admin.inventory'], ORG))).not.toContain('/admin/branding')
    expect(hrefs('user', caps(['it.monitoring.view'], AT_ONE))).toContain('/admin/branding') // one location is enough to view
    // F-1: Fleet changes for holders of a fleet capability (at any scope); camera access, the IT view alone or admin.inventory alone
    // never show it. Changes on it need an administrative role on top (requireFreshFleet) and the database decides per computer.
    expect(NAV.find((i) => i.href === '/admin/fleet')?.needs).toEqual({ anyOf: ['it.software.manage', 'it.script.run', 'it.config.deploy', 'it.patch.manage', 'it.diagnostics'] })
    for (const c of ['it.software.manage', 'it.script.run', 'it.config.deploy', 'it.patch.manage', 'it.diagnostics'] as const) expect(hrefs('admin', caps([c], AT_ONE)), c).toContain('/admin/fleet')
    expect(hrefs('user', caps(['cctv.live', 'cctv.playback', 'cctv.export'], ORG))).not.toContain('/admin/fleet')
    expect(hrefs('user', caps(['it.inventory.view', 'it.monitoring.view'], ORG))).not.toContain('/admin/fleet')
    expect(hrefs('admin', caps(['admin.inventory', 'it.remote.control', 'it.os.deploy'], ORG))).not.toContain('/admin/fleet')
    // E-1: Endpoints is a viewing page (the IT view, as the Device Dashboard); camera access never shows it; an administrator role and
    // admin.inventory without the IT view do not either (the page's management needs both).
    expect(NAV.find((i) => i.href === '/admin/endpoints')?.needs).toEqual({ anyOf: ['it.inventory.view', 'it.monitoring.view'] })
    expect(hrefs('user', caps(['cctv.live', 'cctv.playback', 'cctv.export'], ORG))).not.toContain('/admin/endpoints')
    expect(hrefs('admin', caps(['admin.inventory'], ORG))).not.toContain('/admin/endpoints')
    expect(hrefs('admin', caps(['admin.inventory', 'it.inventory.view'], ORG))).toContain('/admin/endpoints')
    // Add NVR and Add Device are administration: they need an administrative role AND admin.inventory.
    expect(NAV.find((i) => i.href === '/admin/nvrs/new')?.needs).toEqual({ admin: 'admin.inventory' })
    expect(NAV.find((i) => i.href === '/admin/devices')?.needs).toEqual({ admin: 'admin.inventory' })
    // M-1: the central monitoring views need the IT view (camera access or admin.inventory alone never show them); the check and
    // dependency editor is administration (administrative role AND admin.inventory).
    for (const h of ['/devices/incidents', '/devices/availability', '/devices/maintenance']) {
      expect(NAV.find((i) => i.href === h)?.needs, h).toEqual({ anyOf: ['it.inventory.view', 'it.monitoring.view'] })
      expect(hrefs('user', caps(['cctv.live', 'cctv.playback', 'cctv.export'], ORG)), h).not.toContain(h)
      expect(hrefs('admin', caps(['admin.inventory'], ORG)), h).not.toContain(h)
      expect(hrefs('user', caps(['it.monitoring.view'], AT_ONE)), h).toContain(h)
    }
    expect(NAV.find((i) => i.href === '/devices/setup')?.needs).toEqual({ admin: 'admin.inventory' })
    expect(hrefs('operator', caps(['it.monitoring.view', 'it.inventory.view'], ORG))).not.toContain('/devices/setup')
    expect(hrefs('admin', caps(['admin.inventory'], AT_ONE))).not.toContain('/devices/setup')
    expect(hrefs('admin', caps(['admin.inventory'], ORG))).toContain('/devices/setup')
    expect(NAV.filter((i) => i.href.startsWith('/devices/')).every((i) => !i.mobile)).toBe(true)
    // The phone bar keeps short names.
    expect(NAV.filter((i) => i.mobileLabel).map((i) => i.mobileLabel)).toEqual(['Devices', 'Live'])
  })
})
