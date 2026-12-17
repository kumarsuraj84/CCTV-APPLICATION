// Screenshots of every screen of the showcase estate (npm run demo:showcase + npm run demo:showcase:live running), for a management
// presentation, at 1920x1080, 1366x768 and 390x844 (phone), signed in as the right dummy person. Uses the project's own small Chrome
// DevTools Protocol client (tests/journeys/cdp.ts) against a headless Microsoft Edge started separately with its own empty profile:
//
//   "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --headless=new --remote-debugging-port=9561 ^
//      --user-data-dir=%TEMP%\edge-showcase --no-first-run --hide-scrollbars about:blank
//   npm run demo:showcase:capture                         all screens
//   npm run demo:showcase:capture -- --only=10,11         only the screens with these numbers
//
// Each person signs in in a NEW browser context (own cookies); nothing of anybody else's browser is used. The dummy passwords are read
// from the git-ignored credentials file and never printed. The MFA set-up key and QR code are masked in the picture. Output:
// docs/drishti/showcase/{desktop-1920,desktop-1366,mobile-390}/NN-name.png and docs/drishti/showcase/capture-report.json.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

process.chdir(path.resolve(__dirname, '..'))
process.loadEnvFile('.env.local')

const APP = process.env.SHOWCASE_APP ?? 'http://localhost:3212'
const DEBUG_PORT = Number(process.env.SHOWCASE_DEBUG_PORT ?? 9561)
// SHOWCASE_OUT: a folder under docs/drishti/showcase (UI-1: ckdesk-look). SHOWCASE_SIZES: e.g. 1920x1080,1366x768,1024x768,390x844.
const OUT = path.resolve('docs/drishti/showcase', process.env.SHOWCASE_OUT ?? '')
const SIZES: { dir: string; w: number; h: number; maxH: number }[] = process.env.SHOWCASE_SIZES
  ? process.env.SHOWCASE_SIZES.split(',').map((v) => { const [w, h] = v.split('x').map(Number); return { dir: `${w < 768 ? 'mobile' : 'desktop'}-${w}`, w, h, maxH: w < 768 ? 6000 : 2400 } })
  : [
      { dir: 'desktop-1920', w: 1920, h: 1080, maxH: 2400 },
      { dir: 'desktop-1366', w: 1366, h: 768, maxH: 2400 },
      { dir: 'mobile-390', w: 390, h: 844, maxH: 6000 },
    ]

type PersonKey = 'owner' | 'admin' | 'operator' | 'manager_bihar' | 'manager_upw' | 'viewer' | 'auditor'
type Shot = {
  n: string; name: string; title: string; what: string; as: PersonKey | null; url: string
  /** Waits for this text before the picture. */
  wait?: string
  /** Waits for this many playing videos (live). */
  videos?: number
  /** A page-side script run after load (for example opening a menu). */
  before?: string
  /** Phone only: open the "More" menu of the bottom bar first. */
  mobileMore?: boolean
}

const MASK = `(() => {
  for (const p of document.querySelectorAll('p')) if (/One-time password/.test(p.innerText)) for (const c of p.querySelectorAll('code')) c.textContent = '•••••••••••• (masked)'
  for (const k of document.querySelectorAll('[aria-label="Key for the authenticator app"]')) k.textContent = '•••• •••• •••• •••• (masked)'
  for (const c of document.querySelectorAll('code')) if (/^[A-Z2-7 ]{16,}$/.test(c.textContent.trim())) c.textContent = '•••• •••• •••• •••• (masked)'
  for (const i of document.querySelectorAll('img[alt*="QR" i], svg[aria-label*="QR" i], canvas')) i.style.filter = 'blur(14px)'
})()`

const VIDEO_STATE = `(() => {
  const all = []
  const walk = (root) => { for (const e of root.querySelectorAll('*')) { if (e.tagName === 'VIDEO') all.push(e); if (e.shadowRoot) walk(e.shadowRoot) } }
  walk(document)
  return { videos: all.length, playing: all.filter((x) => !x.paused && x.readyState >= 2).length }
})()`

async function main() {
  const only = process.argv.slice(2).find((a) => a.startsWith('--only='))?.slice('--only='.length).split(',').map((s) => s.trim().padStart(2, '0'))
  const { adminClient } = await import('../tests/setup/fixtures')
  const { Cdp, sleep } = await import('../tests/journeys/cdp')
  const S = await import('./lib/showcase')
  const A = await import('./lib/showcase-agent')
  const db = adminClient()

  // Ids for the detail pages, read from the DEMO organisation only.
  const org = (await db.from('organizations').select('id').eq('slug', 'demo-sample-data').single()).data!
  const loc = async (code: string) => (await db.from('locations').select('id').eq('org_id', org.id).eq('code', code).single()).data!.id
  const dm01 = await loc('DM01')
  const dm03 = await loc('DM03')
  const nvr = (await db.from('recorders').select('id, assets!recorders_asset_fk!inner(name)').eq('org_id', org.id).eq('location_id', dm03).eq('assets.name', 'First floor NVR').maybeSingle()).data?.id ?? 'missing'
  const group = (await db.from('camera_groups').select('id').eq('org_id', org.id).eq('name', 'Demo Patna wall').maybeSingle()).data?.id ?? 'missing'
  const entrance = (await db.from('cameras').select('id').eq('org_id', org.id).eq('location_id', dm01).eq('channel', 1).maybeSingle()).data?.id ?? 'missing'
  const endpoint = (await db.from('endpoints').select('asset_id').eq('org_id', org.id).eq('computer_name', 'DEMO-LKO-BO-01').maybeSingle()).data?.asset_id ?? 'missing'
  const policy = (await db.from('branding_policies').select('id').eq('org_id', org.id).eq('name', 'Demo standard location desktop').maybeSingle()).data?.id ?? 'missing'
  const artifact = (await db.from('fleet_artifacts').select('id').eq('org_id', org.id).like('name', 'Demo POS client%').maybeSingle()).data?.id ?? 'missing'
  const rollouts = ((await db.from('fleet_rollouts').select('id, record').eq('ns', `org:${org.id}`)).data ?? []) as unknown as { id: string; record: { title?: string } }[]
  const rollout = (t: string) => rollouts.find((r) => JSON.stringify(r.record).includes(t))?.id ?? 'missing'
  const person = async (email: string) => (await db.from('profiles').select('id').eq('email', email).maybeSingle()).data?.id ?? 'missing'
  const managerId = await person(S.showcaseEmail('manager_bihar'))
  const erp = (await db.from('assets').select('id').eq('org_id', org.id).eq('name', 'Demo ERP server').maybeSingle()).data?.id ?? 'missing'
  const today = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10)

  const SHOTS: Shot[] = [
    { n: '01', name: 'login', title: 'Sign in', what: 'The sign-in page every person starts from (no public sign-up).', as: null, url: '/login' },
    { n: '02', name: 'mfa-enrol', title: 'Two-step sign-in set-up', what: 'Setting up the authenticator app; the key and QR code are masked in this picture.', as: 'operator', url: '/mfa/enrol' },
    { n: '03', name: 'home', title: 'Home', what: 'The status roll-up for the super administrator: cameras, NVRs and devices across all 14 demo locations.', as: 'owner', url: '/home' },
    { n: '04', name: 'locations', title: 'Locations', what: 'Every location the person may see, with camera and device health per location.', as: 'owner', url: '/locations' },
    { n: '05', name: 'location-detail', title: 'Location detail (Patna Boring Road)', what: 'One location: its NVR, cameras (one offline on purpose) and devices.', as: 'owner', url: `/locations/${dm01}` },
    { n: '06', name: 'live-landing', title: 'Camera Live', what: 'The live view starting point: regions, clusters and locations to open.', as: 'owner', url: '/live' },
    { n: '07', name: 'live-wall', title: 'Camera Live wall (Patna Boring Road)', what: 'The live wall of one location; the video is the generated development test picture (DEMO_VIDEO), not a real camera.', as: 'owner', url: `/live?location=${dm01}`, videos: 4 },
    { n: '08', name: 'playback', title: 'Camera Playback', what: 'Recorded playback: the day calendar and timeline of one camera (recordings reported by a pretend NVR, with a gap on one day).', as: 'owner', url: `/playback?camera=${entrance}&day=${today}` },
    { n: '09', name: 'groups', title: 'Camera Grouping', what: 'Camera groups across locations (a group never widens anyone\'s access).', as: 'owner', url: '/groups' },
    { n: '10', name: 'group-detail', title: 'Camera group (Demo Patna wall)', what: 'One group with its cameras from two locations.', as: 'owner', url: `/groups/${group}` },
    { n: '11', name: 'device-dashboard', title: 'Device Dashboard', what: 'Central monitoring: OK / NOT OK / UNKNOWN / STALE / MAINTENANCE per device, each with its reason and evidence time.', as: 'operator', url: '/devices' },
    { n: '12', name: 'incidents', title: 'Incidents', what: 'One incident per root cause: the Ranchi location outage is ONE incident on its router with the devices behind it suppressed.', as: 'operator', url: '/devices/incidents' },
    { n: '13', name: 'availability', title: 'Availability', what: 'Availability over known time only, with the unknown coverage shown separately (monitoring of the demo started when it was built).', as: 'operator', url: '/devices/availability' },
    { n: '14', name: 'maintenance', title: 'Maintenance windows', what: 'A window in progress (Noida switch and its dependants), a weekly window, and one ended early.', as: 'owner', url: '/devices/maintenance' },
    { n: '15', name: 'checks-dependencies', title: 'Checks and dependencies', what: 'Which checks run on each device of a location and the network parent each one depends on.', as: 'owner', url: `/devices/setup?location=${dm01}` },
    { n: '16', name: 'endpoints', title: 'Endpoints', what: 'The enrolled Windows PCs (simulated agents): last check-in, OS, disk, pending restart, enrolment tokens.', as: 'owner', url: '/admin/endpoints' },
    { n: '17', name: 'endpoint-detail', title: 'Endpoint detail (DEMO-LKO-BO-01)', what: 'One PC\'s telemetry: hardware, OS, disk (6 % free on purpose), updates, software, check-ins.', as: 'owner', url: `/admin/endpoints/${endpoint}` },
    { n: '18', name: 'wallpaper', title: 'Wallpaper and screensaver', what: 'The image library, the organisation policy and the head-office override, and the status board with a mix of reported states.', as: 'owner', url: '/admin/branding' },
    { n: '19', name: 'wallpaper-policy', title: 'Wallpaper policy editor', what: 'The organisation policy: image, style, screensaver and lock, with its version history.', as: 'owner', url: `/admin/branding/policies/${policy}` },
    { n: '20', name: 'fleet', title: 'Fleet changes', what: 'The approved library and the rollouts: one finished (one failure), one in its canary soak, one waiting for approval.', as: 'owner', url: '/admin/fleet' },
    { n: '21', name: 'fleet-artifact', title: 'Fleet library item', what: 'An approved (simulated) package: SHA-256, definition, detection rule, review.', as: 'owner', url: `/admin/fleet/artifacts/${artifact}` },
    { n: '22', name: 'fleet-new-rollout', title: 'New rollout wizard', what: 'Planning a rollout: scope, canary, batches, stop rules and approval.', as: 'admin', url: '/admin/fleet/rollouts/new' },
    { n: '23', name: 'fleet-rollout-done', title: 'Rollout detail (Bihar, finished)', what: 'A finished rollout: canary first, then batches; per-computer states with one simulated failure.', as: 'owner', url: `/admin/fleet/rollouts/${encodeURIComponent(rollout('Bihar'))}` },
    { n: '24', name: 'fleet-rollout-canary', title: 'Rollout detail (UP West, in progress)', what: 'A rollout whose canary is verified and is now soaking before the next batch.', as: 'owner', url: `/admin/fleet/rollouts/${encodeURIComponent(rollout('UP West'))}` },
    { n: '25', name: 'fleet-rollout-approval', title: 'Rollout waiting for approval (Delhi NCR)', what: 'A rollout created by the administrator, waiting for a second person to approve it.', as: 'owner', url: `/admin/fleet/rollouts/${encodeURIComponent(rollout('Delhi NCR'))}` },
    { n: '26', name: 'wifi', title: 'Wi-Fi inventory', what: 'Access points, routers and switches with what their documentation says they support (nothing tested on a device).', as: 'operator', url: '/locations/wifi' },
    { n: '27', name: 'users', title: 'Users', what: 'The dummy people of every role.', as: 'owner', url: '/admin/users' },
    { n: '28', name: 'access-editor', title: 'Access editor (Area Manager Bihar)', what: 'One person\'s grants: capabilities at a cluster scope, with the effect previewed before saving.', as: 'owner', url: `/admin/users/${managerId}/access` },
    { n: '29', name: 'access-review', title: 'Access review', what: 'The review of access moved over from the old rules (none in the demo organisation, which never had the old rules).', as: 'owner', url: '/admin/access-review' },
    { n: '30', name: 'monitoring', title: 'Monitoring', what: 'NVR and camera monitoring (Release 1 monitor of the running worker): NVR down, camera offline.', as: 'owner', url: '/admin/monitoring' },
    { n: '31', name: 'health', title: 'Health', what: 'The installation\'s health for super administrators: database, Vault, gateway, worker, migrations, disk.', as: 'owner', url: '/admin/health' },
    { n: '32', name: 'admin-locations', title: 'Locations and NVRs', what: 'The location list with their NVRs and cameras, by region and cluster.', as: 'owner', url: '/admin/locations' },
    { n: '33', name: 'admin-location-detail', title: 'Location administration (Gaya, two NVRs)', what: 'A location with two NVRs: one up, one down on purpose.', as: 'owner', url: `/admin/locations/${dm03}` },
    { n: '34', name: 'admin-nvr-detail', title: 'NVR detail (Gaya first floor, down)', what: 'One NVR: address, login (password write-only), cameras, and why it is down.', as: 'owner', url: `/admin/locations/${dm03}/nvrs/${nvr}` },
    { n: '35', name: 'add-nvr', title: 'Add NVR', what: 'Adding an NVR: cluster, location, address, ports, login.', as: 'owner', url: '/admin/nvrs/new' },
    { n: '36', name: 'regions', title: 'Regions and clusters', what: 'The hierarchy: 2 regions, 4 clusters.', as: 'owner', url: '/admin/regions' },
    { n: '37', name: 'assets', title: 'Assets', what: 'The asset inventory: routers, switches, access points, servers, attendance and footfall machines, PCs.', as: 'owner', url: '/admin/assets' },
    { n: '38', name: 'asset-detail', title: 'Asset detail (Demo ERP server)', what: 'One asset with its identity, dependencies and endpoints.', as: 'owner', url: `/admin/assets/${erp}` },
    { n: '39', name: 'add-device', title: 'Add Device', what: 'Adding a monitored device.', as: 'owner', url: '/admin/devices' },
    { n: '40', name: 'import', title: 'Import', what: 'The CSV import of locations and NVRs (preview before anything is saved).', as: 'owner', url: '/admin/import' },
    { n: '41', name: 'audit', title: 'Audit log', what: 'Every administrative action of the demo set-up, with who, what and when.', as: 'owner', url: '/admin/audit' },
    { n: '42', name: 'account-security', title: 'Account security', what: 'A person\'s own sign-in security: password, two-step sign-in, sessions.', as: 'owner', url: '/account/security' },
    { n: '43', name: 'viewer-home', title: 'What a camera-only viewer sees', what: 'The Demo Location Viewer (live and playback at two locations): the menu shows only CCTV items, no IT pages.', as: 'viewer', url: '/home', mobileMore: true },
    { n: '44', name: 'viewer-live', title: 'Camera-only viewer: Live', what: 'The same viewer\'s live view: only the two locations granted.', as: 'viewer', url: '/live' },
    { n: '45', name: 'manager-locations', title: 'Area manager: only their cluster', what: 'The Bihar area manager sees only the Bihar cluster\'s locations.', as: 'manager_bihar', url: '/locations' },
    { n: '46', name: 'manager-devices', title: 'Area manager: Device Dashboard', what: 'The same manager\'s device view, limited to the Bihar cluster.', as: 'manager_bihar', url: '/devices' },
    { n: '48', name: 'dialog-add-to-group', title: 'Dialog: add a camera to a group', what: 'The soft pop-up window (k3d-dialog) opened from a live tile.', as: 'owner', url: `/live?location=${dm01}`, videos: 1, before: "[...document.querySelectorAll('button')].find((b) => /Add to group/.test(b.textContent))?.click()" },
    { n: '49', name: 'phone-menu', title: 'Phone Menu drawer', what: 'The bottom bar Menu drawer (phone only; desktop shows the sidebar).', as: 'owner', url: '/home', mobileMore: true },
    { n: '47', name: 'auditor-audit', title: 'Auditor: audit log only', what: 'The Demo Auditor holds only the audit-log right (and IT read): the admin menu shows only Audit log.', as: 'auditor', url: '/admin/audit' },
  ]

  const creds = new Map<string, string>()
  for (const line of readFileSync(A.CREDENTIALS_FILE, 'utf8').split('\n')) {
    const m = /(\S+@demo\.example\.test)\s+(\S+)\s*$/.exec(line)
    if (m) creds.set(m[1], m[2])
  }

  for (const s of SIZES) mkdirSync(path.join(OUT, s.dir), { recursive: true })
  const cdp = await Cdp.connect(DEBUG_PORT)
  const pages = new Map<string, Awaited<ReturnType<typeof cdp.newPage>>>()
  const report: { n: string; name: string; title: string; as: string | null; url: string; sizes: { dir: string; file: string; height: number; bytes: number; overflowX: boolean; videos?: unknown }[]; console: string[] }[] = []

  const pageFor = async (as: PersonKey | null) => {
    const key = as ?? 'anonymous'
    const have = pages.get(key)
    if (have) return have
    const page = await cdp.newPage()
    await page.viewport(1920, 1080)
    if (as) {
      const email = S.showcaseEmail(as)
      const password = creds.get(email)
      if (!password) throw new Error(`No dummy password for ${as} in the credentials file.`)
      await page.goto(`${APP}/login`)
      await page.fill('E-mail', email)
      await page.fill('Password', password)
      await page.click('Sign in')
      await page.waitFor(`!location.pathname.startsWith('/login')`, `the sign-in of ${as}`, 60_000)
      await page.settle()
    }
    pages.set(key, page)
    return page
  }

  for (const shot of SHOTS) {
    if (only && !only.includes(shot.n)) continue
    const page = await pageFor(shot.as)
    const entry = { n: shot.n, name: shot.name, title: shot.title, as: shot.as, url: shot.url, sizes: [] as (typeof report)[number]['sizes'], console: [] as string[] }
    const before = page.console.length
    for (const size of SIZES) {
      await page.viewport(size.w, size.h)
      await page.goto(`${APP}${shot.url}`)
      await page.settle(1500, 60_000)
      if (shot.wait) await page.waitForText(shot.wait, 30_000).catch(() => {})
      if (shot.videos) await page.waitFor(`${VIDEO_STATE}.playing >= ${size.w < 768 ? 1 : shot.videos}`, 'playing videos', 45_000).catch(() => {})
      if (shot.mobileMore && size.w < 768) await page.click('Menu').catch(() => {})
      if (shot.before) await page.eval(shot.before).catch(() => {})
      await sleep(800)
      await page.eval(MASK)
      const pic = await page.screenshot(size.maxH)
      const file = `${shot.n}-${shot.name}.png`
      writeFileSync(path.join(OUT, size.dir, file), pic.data)
      const videos = shot.videos ? await page.eval(VIDEO_STATE) : undefined
      entry.sizes.push({ dir: size.dir, file, height: pic.height, bytes: pic.data.length, overflowX: pic.scrollWidth > size.w, ...(videos ? { videos } : {}) })
      console.log(`${shot.n} ${shot.name} ${size.dir}: ${pic.height}px ${(pic.data.length / 1024).toFixed(0)} KB${pic.scrollWidth > size.w ? ` OVERFLOW ${pic.scrollWidth}px` : ''}${videos ? ` ${JSON.stringify(videos)}` : ''} ${(await page.url()).replace(APP, '')}`)
    }
    entry.console = page.console.slice(before).filter((l) => /^(error|exception|warning)/.test(l))
    report.push(entry)
  }
  writeFileSync(path.join(OUT, only ? `capture-report-${only.join('-')}.json` : 'capture-report.json'), JSON.stringify({ app: APP, at: new Date().toISOString(), shots: report }, null, 1))
  cdp.close()
}

main().catch((e) => {
  console.error(e instanceof Error ? (e.stack ?? e.message) : String(e))
  process.exitCode = 1
})
