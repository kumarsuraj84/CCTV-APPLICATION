// The showcase estate for a management presentation, in the LOCAL database only, inside the one DEMO organisation
// ("DEMO organisation (sample data)", slug demo-sample-data). Nothing outside that organisation is read for writing or changed.
//
//   npm run demo:showcase                 builds it (does nothing when the showcase is already there)
//   npm run demo:showcase -- --reset      removes the DEMO organisation and everything in it, and nothing else
//   npm run demo:showcase -- --fresh      removes it and builds it again (new dummy passwords)
//   npm run demo:showcase:live            keeps it alive while screenshots are taken (pretend NVRs and devices on 127.0.0.1, the central
//                                         monitoring ticks for the DEMO organisation, the simulated agents' check-ins)
//
// What is built, through the application's own code paths wherever one exists (the administration services with the dummy people's
// own signed-in clients, the agent routes of the running app over HTTP, the fleet library / rollout / approval functions):
//   people of every role with explicit grants; 2 regions, 4 clusters, 14 locations; 15 NVRs (two of them down) and 77 cameras; about
//   80 network devices with parent dependencies; 30 simulated Windows PCs enrolled through the real enrolment API; two wallpaper
//   images, an organisation policy and a location override with a mix of reported states; an approved (simulated) package and three
//   fleet rollouts (completed with canary, in progress, waiting for approval); central monitoring checks, a maintenance window.
//
// Simulated (said again in the report): the agents (lib/agent/simulator.ts, TypeScript, no Windows), the fleet signer (in this process,
// the project's own signer code with a key made here), the fleet driver cycles (run here under the lease "fleet:showcase"), the package
// bytes (not an executable). Every address the app may contact is 127.0.0.1; dummy passwords are kept only in the git-ignored file
// .superpowers/sdd/drishti2/showcase-credentials.local.txt.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../types/database'

process.chdir(path.resolve(__dirname, '..'))
if (existsSync('.env.local')) process.loadEnvFile('.env.local')

type Db = SupabaseClient<Database>
type AnyRpc = (fn: string, args?: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>
const rpcOf = (c: Db): AnyRpc => (fn, args = {}) => c.rpc(fn as never, args as never) as never

class Stop extends Error {}
const fail = (m: string): never => {
  throw new Stop(m)
}
const must = <T>(what: string, r: { ok: true } & T | { ok: false; error: string }): T => {
  if (!r.ok) throw new Error(`${what}: ${(r as { error: string }).error}`)
  return r as T
}
const step = (m: string) => console.log(`- ${m}`)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const args = process.argv.slice(2)
  const unknown = args.find((a) => !['--reset', '--fresh'].includes(a))
  if (unknown) fail(`Unknown option "${unknown}". Use --reset or --fresh.`)
  const reset = args.includes('--reset')
  const fresh = args.includes('--fresh')
  if (reset && fresh) fail('Use either --reset or --fresh, not both.')

  const { assertLocalStack, adminClient, cleanupOrg } = await import('../tests/setup/fixtures')
  try {
    assertLocalStack()
  } catch {
    fail('Refusing to run: this script only works against the local Supabase stack on port 55321.')
  }
  const { DEMO_ORG_NAME, DEMO_SLUG, isDemoOrg, makePassword } = await import('./lib/demo')
  const admin = adminClient()

  const findOrg = async () => {
    const { data, error } = await admin.from('organizations').select('id, slug, name').eq('slug', DEMO_SLUG).maybeSingle()
    if (error) throw new Error(`Could not look for the demo organisation: ${error.message}`)
    return data
  }

  if (reset || fresh) {
    const org = await findOrg()
    if (!org) console.log('There is no demo organisation to remove.')
    else {
      if (!isDemoOrg(org)) fail(`An organisation with the slug "${DEMO_SLUG}" exists but is not the demo one. Not touching it.`)
      const { data: lease } = await admin.from('worker_leases').select('lease_until, released_at').eq('name', 'central:showcase').maybeSingle()
      if (lease && !lease.released_at && Date.parse(lease.lease_until) > Date.now()) fail('The showcase live script is running (npm run demo:showcase:live). Stop it first (Ctrl+C), then try again.')
      await removeOrg(admin, org.id, cleanupOrg)
      console.log('The demo organisation and everything in it were removed (nothing else was touched).')
    }
    await removeLeftoverPeople(admin)
    if (reset) return
  }
  const existing = await findOrg()
  if (existing) {
    console.log('The demo organisation is already there, so nothing was changed. Use --fresh to rebuild it (new dummy passwords), or --reset to remove it.')
    return
  }
  await build(admin, { DEMO_ORG_NAME, DEMO_SLUG, makePassword })
}

/** Everything of the DEMO organisation, nothing else: the organisation's monitoring rows go with its assets (cascade), then cleanupOrg. */
async function removeOrg(admin: Db, orgId: string, cleanupOrg: (id: string) => Promise<void>) {
  // cleanupOrg refuses anything that is not a test organisation or demo-sample-data, before it deletes anything.
  for (let attempt = 1; ; attempt++) {
    try {
      await cleanupOrg(orgId)
      return
    } catch (e) {
      // The Release 1 monitor (the owner's running worker) may write a status row for a demo NVR between two deletes: try again.
      if (attempt >= 4) throw e
      await sleep(3000)
    }
  }
}

async function removeLeftoverPeople(admin: Db) {
  const { PEOPLE } = await import('./lib/showcase')
  const wanted = new Set(PEOPLE.map((p) => p.email))
  for (let page = 1; ; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 })
    if (error) fail('Could not look for leftover showcase sign-ins: ' + error.message)
    for (const u of data.users) {
      if (!u.email || !wanted.has(u.email.toLowerCase())) continue
      const { data: profile } = await admin.from('profiles').select('id').eq('id', u.id).maybeSingle()
      if (profile) fail(`The e-mail ${u.email} belongs to a profile outside the demo. Not touching it.`)
      await admin.auth.admin.deleteUser(u.id)
    }
    if (data.users.length < 1000) return
  }
}

async function build(admin: Db, demo: { DEMO_ORG_NAME: string; DEMO_SLUG: string; makePassword: () => string }) {
  const S = await import('./lib/showcase')
  const A = await import('./lib/showcase-agent')
  const { serviceClient, localJwtSecret } = await import('../tests/setup/service-keys')
  const { saveRegion, saveCluster } = await import('@/lib/inventory/hierarchy')
  const { saveLocation } = await import('@/lib/inventory/locations')
  const { saveRecorder } = await import('@/lib/inventory/recorder-admin')
  const { saveAsset } = await import('@/lib/inventory/assets')
  const { createGroup, addCameras } = await import('@/lib/groups/service')
  const { createEnrolmentToken, revokeEndpoint } = await import('@/lib/agent/admin')
  const { uploadAsset, publishPolicy } = await import('@/lib/branding/admin')
  const { saveCheck, setDependency, createWindow, cancelWindow } = await import('@/lib/central/admin')
  const { DEFAULTS } = await import('@/lib/central/types')
  const { FleetSigner } = await import('@/lib/fleet/signer-core')
  const { directSignerClient } = await import('@/lib/fleet/signer-http')
  const { generateSigningKey } = await import('@/lib/fleet/envelope')
  const F = await import('@/lib/fleet/admin')
  const { runFleetOrg } = await import('@/lib/fleet/worker')
  const { FleetPC } = await import('@/lib/fleet/agent-sim')
  const { createHmac } = await import('node:crypto')

  mkdirSync(A.STATE_DIR, { recursive: true })
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
  const web = () => serviceClient('app_web')

  // Is the app there (the agents enrol through its real routes)?
  try {
    const r = await fetch(`${A.SHOWCASE_APP}/api/health`)
    if (r.status >= 500) throw new Error(String(r.status))
  } catch {
    fail(`The app is not answering on ${A.SHOWCASE_APP}. Start it (npm run dev) and try again.`)
  }

  step('organisation')
  const org = await admin.from('organizations').insert({ name: demo.DEMO_ORG_NAME, slug: demo.DEMO_SLUG }).select('id').single()
  if (org.error || !org.data) throw new Error(`Could not create the demo organisation: ${org.error?.message}`)
  const orgId = org.data.id

  // ── People ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  step('people')
  const people = new Map<string, { id: string; email: string; password: string; client: Db; role: string; name: string }>()
  const credentials: string[] = ['# Showcase dummy people (DEMO organisation, local database only). Never commit this file.', '']
  const signIn = async (email: string, password: string): Promise<Db> => {
    const c = createClient<Database>(url, anon, { auth: { persistSession: false, autoRefreshToken: false } })
    const { error } = await c.auth.signInWithPassword({ email, password })
    if (error) throw new Error(`sign-in of ${email}: ${error.message}`)
    return c
  }
  for (const p of S.PEOPLE) {
    const password = demo.makePassword()
    const created = await admin.auth.admin.createUser({ email: p.email, password, email_confirm: true })
    if (created.error || !created.data.user) throw new Error(`user ${p.key}: ${created.error?.message}`)
    const id = created.data.user.id
    const prof = await admin.from('profiles').insert({ id, org_id: orgId, email: p.email, full_name: p.name, role: p.role, must_reset_password: false })
    if (prof.error) throw new Error(`profile ${p.key}: ${prof.error.message}`)
    people.set(p.key, { id, email: p.email, password, client: null as unknown as Db, role: p.role, name: p.name })
    credentials.push(`${p.name.padEnd(28)} ${p.role.padEnd(15)} ${p.email.padEnd(45)} ${password}`)
  }
  writeFileSync(A.CREDENTIALS_FILE, credentials.join('\n') + '\n')
  const owner = people.get('owner')!
  const g0 = await rpcOf(admin)('grant_platform_owner_all', { p_org: orgId, p_user: owner.id })
  if (g0.error) throw new Error(`super administrator rights: ${g0.error.message}`)
  for (const p of people.values()) p.client = await signIn(p.email, p.password)
  const ownerActor = { id: owner.id, orgId, role: 'platform_owner' as const }
  const inv = { admin: web(), rls: owner.client }

  // ── Hierarchy ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  step('regions, clusters, locations')
  const regionIds = new Map<string, string>()
  for (const r of S.REGIONS) regionIds.set(r.code, must(`region ${r.code}`, await saveRegion(inv, ownerActor, { code: r.code, name: r.name })).id)
  const clusterIds = new Map<string, string>()
  for (const c of S.CLUSTERS) clusterIds.set(c.code, must(`cluster ${c.code}`, await saveCluster(inv, ownerActor, { code: c.code, name: c.name, regionId: regionIds.get(c.region)! })).id)
  const locIds = new Map<string, string>()
  for (const l of S.LOCATIONS) {
    const r = must(`location ${l.code}`, await saveLocation(inv, ownerActor, { code: l.code, kind: l.kind, name: l.name, city: l.city, state: l.state, zone: l.state, clusterId: clusterIds.get(l.cluster)!, isActive: true }))
    locIds.set(l.code, r.locationId)
  }

  // ── NVRs and cameras ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
  step('NVRs and cameras')
  const nvrIds = new Map<string, string>() // `${code}:${index}`
  const camerasByLocation = new Map<string, { id: string; name: string; channel: number }[]>()
  for (const l of S.LOCATIONS) {
    for (const [i, r] of l.nvrs.entries()) {
      const saved = must(`NVR ${l.code} ${r.name}`, await saveRecorder(inv, ownerActor, locIds.get(l.code)!, {
        name: r.name, host: '127.0.0.1', httpPort: r.httpPort, rtspPort: r.rtspPort, username: S.DEMO_NVR_USER, password: S.DEMO_NVR_PASSWORD,
        expectedChannels: r.cameras, clockOffsetSec: null,
      }))
      nvrIds.set(`${l.code}:${i}`, saved.recorderId)
      const { data: cams } = await admin.from('cameras').select('id, channel').eq('recorder_id', saved.recorderId).order('channel')
      for (const c of cams ?? []) {
        const name = `${l.nvrs.length > 1 ? (i === 0 ? 'GF ' : 'FF ') : ''}${S.CAMERA_NAMES[(c.channel - 1) % S.CAMERA_NAMES.length]}`
        const u = await admin.from('cameras').update({ name }).eq('id', c.id)
        if (u.error) throw new Error(`camera name: ${u.error.message}`)
        const list = camerasByLocation.get(l.code) ?? []
        list.push({ id: c.id, name, channel: c.channel })
        camerasByLocation.set(l.code, list)
      }
    }
  }

  // ── Devices and their dependencies ────────────────────────────────────────────────────────────────────────────────────────────────
  step('devices')
  const deviceIds = new Map<string, string>()
  for (const d of S.DEVICES) {
    const r = must(`device ${d.key}`, await saveAsset(inv, ownerActor, {
      name: d.name, type: d.type, locationId: locIds.get(d.location)!, ip: d.port === null ? null : '127.0.0.1', tcpPort: d.port,
      vendor: d.vendor ?? null, model: d.model ?? null, firmware: d.firmware ?? null, serial: d.serial ?? null, criticality: d.criticality ?? null,
      managementMode: d.managementMode ?? null, lifecycleState: 'active', role: d.type === 'router' ? 'Location uplink (demo)' : null,
      notes: 'Demo device (showcase). Its address is this computer.',
    }))
    deviceIds.set(d.key, r.assetId)
  }
  for (const l of S.LOCATIONS) {
    // The location's uplink (the implicit parent of every device without an explicit one). There is no screen for it yet; the
    // fixtures and this script set the column directly.
    const u = await admin.from('locations').update({ uplink_asset_id: deviceIds.get(`${l.code}:router`)! }).eq('id', locIds.get(l.code)!)
    if (u.error) throw new Error(`uplink ${l.code}: ${u.error.message}`)
  }
  for (const d of S.DEVICES) {
    if (!d.parent || d.type === 'switch') continue
    must(`dependency ${d.key}`, await setDependency(owner.client, deviceIds.get(d.key)!, deviceIds.get(d.parent)!))
  }
  // NVRs hang off their location's switch.
  for (const l of S.LOCATIONS) for (const [i] of l.nvrs.entries()) {
    must(`dependency NVR ${l.code}`, await setDependency(owner.client, nvrIds.get(`${l.code}:${i}`)!, deviceIds.get(`${l.code}:switch`)!))
  }

  // ── Grants of the other people ────────────────────────────────────────────────────────────────────────────────────────────────────
  step('access grants')
  for (const p of S.PEOPLE) {
    if (p.grants === 'platform_owner_all') continue
    const id = people.get(p.key)!.id
    const p_grants = p.grants.flatMap((g) => g.capabilities.flatMap((capability) => {
      const sc = g.scope
      if (sc.kind === 'organization') return [{ capability, scope_kind: 'organization' }]
      return sc.codes.map((code) => ({ capability, scope_kind: sc.kind, scope_id: sc.kind === 'cluster' ? clusterIds.get(code)! : locIds.get(code)! }))
    }))
    const r = await rpcOf(admin)('grant_access', { p_org: orgId, p_user: id, p_grants, p_actor: owner.id, p_reason: `Showcase: ${p.name}` })
    if (r.error) throw new Error(`grants of ${p.key}: ${r.error.message}`)
    if (p.home) await admin.from('profiles').update({ location_id: locIds.get(p.home)! }).eq('id', id)
  }
  await admin.from('profiles').update({ location_id: locIds.get('DMHO')! }).eq('id', owner.id)
  // Sessions again so that everyone's capabilities are current.
  for (const p of people.values()) p.client = await signIn(p.email, p.password)
  inv.rls = owner.client

  // ── Camera groups ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  step('camera groups')
  const groupDeps = { admin: web(), rls: owner.client }
  const cams = (codes: string[], name?: string) => codes.flatMap((c) => (camerasByLocation.get(c) ?? []).filter((x) => !name || x.name.endsWith(name)).map((x) => x.id))
  for (const [name, ids] of [
    ['Demo entrances (all locations)', cams(['DM01', 'DM02', 'DM03', 'DM04', 'DM06', 'DM07', 'DM08', 'DM09', 'DM10', 'DM11', 'DM12'], 'Entrance')],
    ['Demo cash and billing', [...cams(['DM01', 'DM02', 'DM04', 'DM08', 'DM11'], 'Billing counter'), ...cams(['DM01', 'DM02', 'DM04', 'DM08', 'DM11'], 'Cash office')]],
    ['Demo Patna wall', cams(['DM01', 'DM02'])],
    ['Demo DC loading', cams(['DMDC'])],
  ] as const) {
    const g = must(`group ${name}`, await createGroup(groupDeps, ownerActor, name))
    must(`cameras of ${name}`, await addCameras(groupDeps, ownerActor, g.groupId, [...ids]))
  }

  // ── Fleet signer key (before enrolment, so the computers trust it from the start) ─────────────────────────────────────────────────
  step('fleet signing key (in-process signer, key made here)')
  const signerDb = serviceClient('fleet_signer')
  const key = generateSigningKey()
  const signer = new FleetSigner({ db: () => ({ rpc: (fn, a) => rpcOf(signerDb)(fn, a) as never }), key: { keyId: key.keyId, privateKey: key.privateKey, x: key.x, y: key.y } })
  const pub = await signer.publish(orgId)
  if (!pub.ok) throw new Error(`signer publish: ${pub.error}`)
  const adminP = people.get('admin')!
  const aal2 = (u: { id: string; email: string }): Db => {
    const now = Math.floor(Date.now() / 1000)
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const head = b64({ alg: 'HS256', typ: 'JWT' })
    const body = b64({ aud: 'authenticated', iat: now, exp: now + 600, sub: u.id, email: u.email, role: 'authenticated', aal: 'aal2', amr: [{ method: 'password', timestamp: now }, { method: 'totp', timestamp: now }], session_id: randomUUID(), is_anonymous: false })
    const jwt = `${head}.${body}.${createHmac('sha256', localJwtSecret()).update(`${head}.${body}`).digest('base64url')}`
    return createClient<Database>(url, anon, { auth: { persistSession: false, autoRefreshToken: false }, global: { headers: { Authorization: `Bearer ${jwt}` } } })
  }
  const confirmed = await F.decideSigningKey(aal2(adminP), orgId, key.keyId, 'confirm')
  if (!confirmed.ok) throw new Error(`confirm signing key: ${confirmed.error}`)

  // ── Windows endpoints through the real enrolment API ──────────────────────────────────────────────────────────────────────────────
  step('Windows endpoints (simulated agents, real enrolment and check-in API)')
  const adminActor = { id: adminP.id, orgId }
  type Sim = ReturnType<typeof A.newSim>
  const sims = new Map<string, { sim: Sim; keys: { key_id: string; x: string; y: string }[] }>()
  for (const pc of S.PCS) {
    const t = must(`token ${pc.name}`, await createEnrolmentToken(web(), adminActor, { locationId: locIds.get(pc.location)!, validHours: 24, label: `Showcase ${pc.name}` }))
    const sim = A.newSim(pc)
    const r = await sim.enrol(t.token)
    if (r.status !== 200) throw new Error(`enrol ${pc.name}: HTTP ${r.status} ${JSON.stringify(r.body)}`)
    sims.set(pc.name, { sim, keys: ((r.body as { signing_keys?: { key_id: string; x: string; y: string }[] }).signing_keys ?? []) })
    if (pc.presence === 'never') continue
    const c1 = await sim.checkin({ doc: A.telemetryFor(pc, 'inventory'), kind: 'inventory' })
    if (!c1.some((x) => x.status === 200)) throw new Error(`check-in ${pc.name}: ${JSON.stringify(c1.at(-1))}`)
  }
  // An open token for the next PC at Noida, and one that was revoked.
  must('open token', await createEnrolmentToken(web(), adminActor, { locationId: locIds.get('DM11')!, validHours: 168, label: 'Showcase: next till PC at Noida' }))
  for (const pc of S.PCS.filter((p) => p.presence === 'revoked')) {
    must(`revoke ${pc.name}`, await revokeEndpoint(web(), adminActor, sims.get(pc.name)!.sim.disk.endpointId!, 'Replaced by a new PC (showcase)'))
  }

  // ── Wallpaper and screensaver ─────────────────────────────────────────────────────────────────────────────────────────────────────
  step('wallpaper and screensaver')
  const imgOrg = S.brandingPng(['DRISHTI', 'DEMO'], [16, 42, 84], [40, 120, 160])
  const imgHo = S.brandingPng(['DRISHTI', 'DEMO HO'], [60, 30, 80], [180, 80, 60])
  writeFileSync(path.join(A.STATE_DIR, 'showcase-wallpaper.png'), imgOrg)
  const a1 = must('image 1', await uploadAsset(web(), adminActor, { name: 'Demo location wallpaper', family: null, fileName: 'demo-location-wallpaper.png', bytes: imgOrg }))
  const a2 = must('image 2', await uploadAsset(web(), adminActor, { name: 'Demo head office wallpaper', family: null, fileName: 'demo-ho-wallpaper.png', bytes: imgHo }))
  const base = { policyId: null, scopeId: null as string | null, style: 'fill' as const, saver: 'ribbons' as const, timeoutSec: 600, secure: true, slideshow: [] as string[], note: null }
  must('org policy', await publishPolicy(web(), adminActor, { ...base, name: 'Demo standard location desktop', scopeKind: 'organization', mode: 'enforced', wallpaperAssetId: a1.id, note: 'Showcase: the standard wallpaper and a locked screensaver after 10 minutes.' }))
  must('HO policy', await publishPolicy(web(), adminActor, { ...base, name: 'Demo head office desktop', scopeKind: 'location', scopeId: locIds.get('DMHO')!, mode: 'default', wallpaperAssetId: a2.id, saver: 'blank', timeoutSec: 900, note: 'Showcase: the head office uses its own picture.' }))

  for (const pc of S.PCS.filter((p) => p.presence === 'live' || p.presence === 'silent')) {
    const { sim } = sims.get(pc.name)!
    const res = await sim.checkin({ doc: A.telemetryFor(pc, 'health'), kind: 'health' })
    const ans = res.filter((x) => x.status === 200).at(-1)?.body as { branding?: { version_id: string; wallpaper: { sha256: string; format: string; style: string } | null; screensaver: { saver: string; timeout_sec: number; secure: boolean } | null } | null } | undefined
    const want = ans?.branding
    if (!want || pc.branding === 'none') continue
    const now = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString().replace('.000Z', 'Z')
    if (pc.branding !== 'downloading' && want.wallpaper) await sim.fetchAsset(want.wallpaper.sha256)
    const readback = { wallpaper_path: want.wallpaper ? `C:\\ProgramData\\Drishti\\Agent\\branding\\${want.wallpaper.sha256}.${want.wallpaper.format}` : null, style: want.wallpaper?.style ?? null, saver: want.screensaver?.saver ?? null, timeout_sec: want.screensaver?.timeout_sec ?? null, secure: want.screensaver?.secure ?? null, active: true }
    const sid = S.demoSid(S.PCS.indexOf(pc))
    const session = (state: string, extra: Record<string, unknown> = {}) => ({ sid, session_id: 1, session_kind: 'console', state, observed_at: now, attempts: 1, ...extra })
    const report: Record<string, unknown> = { version_id: want.version_id, observed_at: now, endpoint: { state: 'staged' } }
    switch (pc.branding) {
      case 'verified': report.sessions = [session('configuration_verified', { readback })]; break
      case 'awaiting_verification': report.sessions = [session('applied_awaiting_verification', { readback: { ...readback, active: null } })]; break
      case 'waiting_for_login': report.sessions = [session('waiting_for_login', { session_id: null, reason: 'Nobody is signed in on this till PC.' })]; break
      case 'policy_conflict': report.sessions = [session('policy_conflict', { reason: 'A Group Policy setting owns the desktop wallpaper on this PC (demo).' })]; break
      case 'failed': report.endpoint = { state: 'failed', reason: 'Not enough free disk space to stage the image (demo).' }; break
      case 'staged': break
      case 'downloading': report.endpoint = { state: 'downloading' }; break
    }
    await sim.checkin({ brandingReport: report })
  }

  // ── Fleet changes ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  step('fleet changes (library, review, rollouts, simulated computers)')
  const fakePackage = (seed: string) => Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.from(`Drishti showcase simulated package ${seed}: not an installer, never executed anywhere.`)])
  const productCode = `{${randomUUID().toUpperCase()}}`
  const definition = JSON.stringify({
    params_schema: { channel: { type: 'string', label: 'Update channel', required: false, max_length: 20, enum: ['stable', 'beta'], default: 'stable' } },
    run: { args: ['CHANNEL={channel}'], timeout_sec: 600, success_exit_codes: [0, 3010], reboot_exit_codes: [3010] },
    detection: { type: 'msi_product', product_code: productCode, present: true },
  })
  const up = await F.uploadArtifact(web(), adminP.client, { orgId, family: null, name: 'Demo POS client 4.2.0 (simulated package)', description: 'Showcase: the till software update. The file is a stand-in (not an installer).', action: 'software.install', risk: 'medium', file: { name: 'demo-pos-client-4.2.0.msi', bytes: fakePackage('pos') }, definitionJson: definition, rollbackFamily: null })
  if (!up.ok) throw new Error(`upload: ${up.error} ${(up.issues ?? []).join('; ')}`)
  must('review', await F.reviewArtifact(owner.client, up.id, 'approved', 'Showcase: checked the definition and the SHA-256 against the vendor note.'))
  const up2 = await F.uploadArtifact(web(), adminP.client, { orgId, family: null, name: 'Demo label printer driver 2.1 (simulated package)', description: 'Showcase: waiting for a second person to review it.', action: 'software.install', risk: 'medium', file: { name: 'demo-label-driver-2.1.msi', bytes: fakePackage('driver') }, definitionJson: definition.replace(productCode, `{${randomUUID().toUpperCase()}}`), rollbackFamily: null })
  if (!up2.ok) throw new Error(`upload 2: ${up2.error}`)

  const fleetPcs = new Map<string, InstanceType<typeof FleetPC>>()
  for (const pc of S.PCS.filter((p) => p.fleet !== 'none' && p.presence === 'live')) {
    const s = sims.get(pc.name)!
    const behaviour = pc.fleet === 'fail' ? () => ({ outcome: 'failed' as const, exit_code: 1603, message: 'The installer reported a fatal error (simulated).' }) : undefined
    const f = new FleetPC(s.sim, { behaviour })
    f.trustKeys(s.keys)
    fleetPcs.set(pc.name, f)
  }
  for (const f of fleetPcs.values()) await f.cycle()

  const mw = serviceClient('monitor_worker')
  // A fixed holder: a run that stopped half way left its lease (and the engine's offering lease) with this same holder, which may take
  // them again at once instead of waiting for them to run out.
  const holder = S.SHOWCASE_HOLDER
  const got = await rpcOf(mw)('worker_acquire_lease', { p_name: 'fleet:showcase', p_holder: holder, p_ttl_sec: 900, p_holder_info: { showcase: true } })
  if (got.error) throw new Error(`fleet lease: ${got.error.message}`)
  const row = (got.data as { acquired: boolean; fencing_token: number | null }[])[0]
  if (!row?.acquired || row.fencing_token === null) fail('The lease "fleet:showcase" is held by another process. Wait 15 minutes and try again.')
  const token = Number(row.fencing_token)
  const deps = { rpc: (fn: string, a: Record<string, unknown>) => rpcOf(mw)(fn, a) as never, lease: { name: 'fleet:showcase', token: () => token }, signer: directSignerClient(signer), holder }
  const cycle = async (pcs: InstanceType<typeof FleetPC>[]) => {
    const report = { orgs: 1, reports: 0, offered: 0, signed: 0, sign_failed: 0, requests: 0, signer_up: true }
    await runFleetOrg(deps as never, orgId, report, true)
    for (const p of pcs) await p.cycle()
  }
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const endpointIds = (names: string[]) => names.map((n) => sims.get(n)!.sim.disk.endpointId!)
  const input = (title: string, names: string[], o: Partial<import('@/lib/fleet/admin').RolloutInput> = {}): import('@/lib/fleet/admin').RolloutInput => ({
    title, artifactId: up.id, params: { channel: 'stable' }, scopeKind: 'endpoint', scopeIds: endpointIds(names), exclude: [], notBefore: iso(Date.now() - 60_000),
    expiresAt: iso(Date.now() + 6 * 86_400_000), window: null, canary: { mode: 'first_n', count: 1, soakMinutes: 0 }, batchSize: 3, globalConcurrency: 10,
    perLocationConcurrency: 5, batchSoakMinutes: 0, stopAfterFailures: 3, stopAfterFailurePct: 60, stopAfterConsecutive: 3, maxAttempts: 1, risk: 'medium', ...o,
  })
  const subjectOf = async (id: string) => ((await admin.from('fleet_rollouts').select('record').eq('ns', `org:${orgId}`).eq('id', id).single()).data as unknown as { record: { approval_subject: string } }).record.approval_subject
  const stateOf = async (id: string) => ((await admin.from('fleet_rollouts').select('state').eq('ns', `org:${orgId}`).eq('id', id).single()).data as { state: string }).state
  const createApproved = async (inp: import('@/lib/fleet/admin').RolloutInput, approve: boolean) => {
    const c = await F.createRollout(web(), adminP.client, { id: adminP.id, orgId }, inp)
    if (!c.ok) throw new Error(`rollout ${inp.title}: ${c.error} ${(c.issues ?? []).join('; ')}`)
    if (approve) {
      const d = await F.decideRollout(web(), owner.client, { id: owner.id, orgId }, c.rolloutId, { decision: 'approve', subject: await subjectOf(c.rolloutId), acknowledged: true, note: 'Showcase: approved after the canary plan was checked.' })
      if (!d.ok) throw new Error(`approve ${inp.title}: ${d.error}`)
    }
    return c.rolloutId
  }
  // 1. Bihar: canary, then batches; one till PC's package fails (simulated) -> finished with one failure.
  const bihar = S.PCS.filter((p) => fleetPcs.has(p.name) && S.LOCATIONS.find((l) => l.code === p.location)!.cluster === 'DEMO-BIH').map((p) => p.name)
  const r1 = await createApproved(input('Demo POS client 4.2.0 for Bihar', bihar), true)
  for (let i = 0; i < 40 && !['completed', 'partially_failed', 'failed', 'stopped'].includes(await stateOf(r1)); i++) await cycle(bihar.map((n) => fleetPcs.get(n)!))
  // 2. UP West: the canary ran and is verified; the rollout now soaks for two hours before the next batch (in progress).
  const upw = S.PCS.filter((p) => fleetPcs.has(p.name) && S.LOCATIONS.find((l) => l.code === p.location)!.cluster === 'DEMO-UPW').map((p) => p.name)
  const r2 = await createApproved(input('Demo POS client 4.2.0 for UP West', upw, { canary: { mode: 'first_n', count: 1, soakMinutes: 120 } }), true)
  for (let i = 0; i < 12; i++) await cycle(upw.map((n) => fleetPcs.get(n)!))
  // 3. Delhi NCR: created by the administrator, waiting for a second person's approval.
  const ncr = ['DEMO-NOI-POS-01', 'DEMO-NOI-POS-02', 'DEMO-GGN-POS-01']
  await createApproved(input('Demo POS client 4.2.0 for Delhi NCR', ncr, { canary: { mode: 'first_n', count: 1, soakMinutes: 30 } }), false)
  await rpcOf(mw)('worker_release_lease', { p_name: 'fleet:showcase', p_holder: holder, p_fencing_token: token })
  console.log(`  rollout states: Bihar ${await stateOf(r1)}, UP West ${await stateOf(r2)}, Delhi NCR waiting for approval`)

  // ── Central monitoring: checks, maintenance windows ───────────────────────────────────────────────────────────────────────────────
  step('monitoring checks and maintenance windows')
  const ownerMon = await signIn(owner.email, owner.password)
  const check = async (assetId: string, kind: keyof typeof DEFAULTS, o: Partial<{ intervalSec: number; timeoutMs: number; freshnessSec: number; openAfter: number; closeAfter: number; params: Record<string, number> }> = {}) => {
    const d = DEFAULTS[kind]
    must(`check ${kind}`, await saveCheck(ownerMon, { assetId, kind, enabled: true, intervalSec: o.intervalSec ?? d.intervalSec, timeoutMs: o.timeoutMs ?? d.timeoutMs, freshnessSec: o.freshnessSec ?? d.freshnessSec, openAfter: o.openAfter ?? d.openAfter, closeAfter: o.closeAfter ?? d.closeAfter, params: o.params ?? d.params }))
  }
  const fast = { intervalSec: 30, timeoutMs: 2000, freshnessSec: 180, openAfter: 2, closeAfter: 1 }
  for (const d of S.DEVICES) {
    await check(deviceIds.get(d.key)!, 'reachability', d.behaviour === 'stale' ? { ...fast, freshnessSec: 60 } : fast)
    if (d.certDaysLeft !== undefined) await check(deviceIds.get(d.key)!, 'cert_expiry', { intervalSec: 120, timeoutMs: 3000, freshnessSec: 600, params: { port: d.port!, warn_days: 14 } })
  }
  for (const id of nvrIds.values()) await check(id, 'reachability', fast)
  const { data: pcAssets } = await admin.from('endpoints').select('asset_id, computer_name, state').eq('org_id', orgId)
  for (const e of pcAssets ?? []) {
    if (e.state !== 'active') continue
    await check(e.asset_id, 'agent_heartbeat', { intervalSec: 60, timeoutMs: 1000, freshnessSec: 300, params: { max_silence_sec: 600 } })
    await check(e.asset_id, 'disk_free', { intervalSec: 120, timeoutMs: 1000, freshnessSec: 21_600, params: { min_free_pct: 10 } })
    await check(e.asset_id, 'pending_reboot', { intervalSec: 120, timeoutMs: 1000, freshnessSec: 21_600 })
    await check(e.asset_id, 'patch_age', { intervalSec: 300, timeoutMs: 1000, freshnessSec: 172_800, params: { max_days: 45 } })
  }
  const now = Date.now()
  must('window Noida', await createWindow(ownerMon, { scopeKind: 'asset', scopeId: deviceIds.get('DM11:switch')!, includeDependants: true, timezone: 'Asia/Kolkata', reason: 'Demo: switch firmware upgrade at Noida (planned).', kind: 'once', startsAt: new Date(now - 10 * 60_000).toISOString(), endsAt: new Date(now + 4 * 3_600_000).toISOString() }))
  const day = (ms: number) => new Date(ms + 5.5 * 3_600_000).toISOString().slice(0, 10)
  must('window HO weekly', await createWindow(ownerMon, { scopeKind: 'location', scopeId: locIds.get('DMHO')!, includeDependants: false, timezone: 'Asia/Kolkata', reason: 'Demo: weekly server patching at head office (Sunday night).', kind: 'weekly', weekdays: [7], startTime: '02:00', durationMinutes: 120, validFrom: day(now), validUntil: day(now + 120 * 86_400_000) }))
  const ended = must('window Dhanbad', await createWindow(ownerMon, { scopeKind: 'location', scopeId: locIds.get('DM07')!, includeDependants: false, timezone: 'Asia/Kolkata', reason: 'Demo: electrical work at Dhanbad (ended early).', kind: 'once', startsAt: new Date(now + 26 * 3_600_000).toISOString(), endsAt: new Date(now + 30 * 3_600_000).toISOString() }))
  must('cancel window', await cancelWindow(ownerMon, ended.value, 'Demo: the electrician came earlier; no outage needed.'))

  // ── State for the live script ─────────────────────────────────────────────────────────────────────────────────────────────────────
  A.writeAgentState({ orgId, pcs: S.PCS.map((p) => ({ name: p.name, endpointId: sims.get(p.name)?.sim.disk.endpointId ?? null, disk: sims.get(p.name)?.sim.disk ?? null })) })

  const camCount = [...camerasByLocation.values()].reduce((s, l) => s + l.length, 0)
  console.log('')
  console.log(`Showcase built in the DEMO organisation: ${S.REGIONS.length} regions, ${S.CLUSTERS.length} clusters, ${S.LOCATIONS.length} locations, ${nvrIds.size} NVRs, ${camCount} cameras, ${S.DEVICES.length} devices, ${S.PCS.length} simulated PCs, ${S.PEOPLE.length} people.`)
  console.log(`Dummy sign-ins are in ${path.relative(process.cwd(), A.CREDENTIALS_FILE)} (git-ignored). They are not printed here.`)
  console.log('Next: npm run demo:showcase:live (keep it running while the screens are looked at).')
}

main().catch((e) => {
  console.error(e instanceof Stop ? e.message : e instanceof Error ? (e.stack ?? e.message) : e)
  process.exitCode = 1
})
