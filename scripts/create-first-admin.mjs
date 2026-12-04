// DW-2: creates the FIRST super administrator of a new production installation (install-citykart.md step A9), through the app's own
// API site (SUPABASE_URL) with the service_role key, both read from the web app's env file. Refuses when a super administrator exists
// already (the others are made in the app, Admin > Users). Fix round 1 (R7): the first owner is claimed in the database first
// (first_owner_claim, migration 20261021000070: never two), and a run that stopped half way is completed by running it again. The
// organisation is created when it does not exist yet (a new database has none). The password is a ONE-TIME password: the person must choose their own at the first sign-in (must_reset_password), and then
// sets up the two-step code.
//
//   node scripts/create-first-admin.mjs --env-file <ConfigDir>\web.env --email it.admin@citykart.example --name "IT Admin"
//        [--org-name CityKart] [--org-slug citykart] [--password-env NAME] [--dry-run]
//
// --password-env NAME: the one-time password from that environment variable (nothing printed); without it one is generated and
// printed ONCE (hand it over in person; it stops working at the first sign-in). Nothing else is printed but names and ids.
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { createClient } from '@supabase/supabase-js'

const args = process.argv.slice(2)
const valueOf = (name) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
class Stop extends Error {}
/** Ends the run with this message and exit code 1 (never process.exit while requests may still be open). */
const fail = (message) => {
  throw new Stop(message)
}

async function main() {
const envFile = valueOf('env-file')
if (!envFile || !existsSync(envFile)) fail('Give --env-file <the web app\'s web.env> (it holds SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY).')
// Fix round 1: the addresses and the key come from THIS file only (never from variables this shell happens to have, such as a
// development stack's: process.loadEnvFile would not override them).
const fileEnv = parseEnv(readFileSync(envFile, 'utf8'))
const url = fileEnv.SUPABASE_URL || fileEnv.NEXT_PUBLIC_SUPABASE_URL
const serviceKey = fileEnv.SUPABASE_SERVICE_ROLE_KEY
if (!url || !serviceKey) fail(`${envFile} has no SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.`)
const email = String(valueOf('email') ?? '').trim().toLowerCase()
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Give --email <the administrator\'s e-mail address>.')
const fullName = String(valueOf('name') ?? '').trim()
if (!fullName) fail('Give --name "<the administrator\'s full name>".')
const orgName = String(valueOf('org-name') ?? 'CityKart').trim()
const orgSlug = String(valueOf('org-slug') ?? 'citykart').trim()
if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(orgSlug)) fail('--org-slug must be lower-case letters, digits and hyphens.')
const passwordEnv = valueOf('password-env')
let password = passwordEnv ? process.env[passwordEnv] : undefined
if (passwordEnv && !password) fail(`Environment variable ${passwordEnv} is not set.`)
const generated = !password
// Auth's rule (auth.env): at least 10 characters with lower-case, upper-case letters and digits.
if (generated) password = `${randomBytes(18).toString('base64url')}Aa7`
if (!(password.length >= 10 && /[a-z]/.test(password) && /[A-Z]/.test(password) && /[0-9]/.test(password))) fail('The password needs 10 characters or more with lower-case and upper-case letters and digits.')

const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })

// Fix round 1 (R7): read only first (the dry run stops after this).
const { data: owners, error: ownersErr } = await admin.from('profiles').select('id, email').eq('role', 'platform_owner')
if (ownersErr) fail(`The database does not answer through ${url}: ${ownersErr.message}`)
const sameOwner = owners.find((o) => String(o.email ?? '').toLowerCase() === email)
if (owners.length > 0 && !sameOwner) fail('A super administrator exists already: make further administrators in the app (Admin > Users). Nothing was changed.')
let { data: org } = await admin.from('organizations').select('id, name').eq('slug', orgSlug).maybeSingle()
if (args.includes('--dry-run')) {
  const what = sameOwner ? `complete the setup of the super administrator ${email} (whatever a run that stopped half way left undone)` : `create ${email} as super administrator with a one-time password`
  console.log(`Dry run (nothing written): would claim the first super administrator for ${email} in the database, ${org ? `use the organisation ${org.name}` : `create the organisation ${orgName} (${orgSlug})`}, ${what}, and grant the full set of rights.`)
  return
}

// Fix round 1 (R7): the claim, in the database (migration 20261021000070): one first owner, ever; the same address resumes.
const { data: claim, error: claimErr } = await admin.rpc('first_owner_claim', { p_email: email })
if (claimErr) fail(`The first super administrator could not be claimed (is migration 20261021000070 applied?): ${claimErr.message}. Nothing was changed.`)
if (claim === 'taken') fail('The first super administrator was claimed for another e-mail address (by an earlier run): run the command again with that address, or make further administrators in the app. Nothing was changed.')
if (claim === 'exists') fail('A super administrator exists already: make further administrators in the app (Admin > Users). Nothing was changed.')
if (claim !== 'claimed' && claim !== 'resume') fail(`Unexpected answer from first_owner_claim: ${String(claim)}. Nothing was changed.`)
const resuming = claim === 'resume'
if (resuming) console.log(`Completing the setup of ${email} (an earlier run claimed it; only what is missing is done).`)
const again = 'Run the same command again: it completes what is missing.'

if (!org) {
  const { data: made, error } = await admin.from('organizations').insert({ name: orgName, slug: orgSlug, is_owner: true }).select('id, name').single()
  if (error || !made) fail(`Could not create the organisation: ${error?.message ?? 'unknown error'}. ${again}`)
  org = made
  console.log(`Created the organisation ${org.name} (${org.id}).`)
}

// The user: the one an earlier run made (found by its address), else a new one.
let user = null
for (let page = 1; page <= 100 && !user; page++) {
  const { data: list, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 })
  if (error) fail(`Could not read the users: ${error.message}. ${again}`)
  user = list.users.find((u) => String(u.email ?? '').toLowerCase() === email) ?? null
  if (list.users.length < 1000) break
}
const { data: profile, error: prErr } = user ? await admin.from('profiles').select('id, org_id, role, must_reset_password').eq('id', user.id).maybeSingle() : { data: null, error: null }
if (prErr) fail(`Could not read the profile: ${prErr.message}. ${again}`)
if (profile && (profile.role !== 'platform_owner' || profile.org_id !== org.id)) fail(`${email} is an existing user who is not the super administrator of ${org.name}: nothing more was changed (choose another address, or change that user in the app).`)
// The one-time password is set while the person has not chosen their own yet (never over a password they chose).
const setPassword = !profile || profile.must_reset_password === true
if (!user) {
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (error || !data.user) fail(`Could not create the user: ${error?.message ?? 'unknown error'}. ${again}`)
  user = data.user
  console.log(`Created the user ${email} (${user.id}).`)
} else if (setPassword) {
  const { error } = await admin.auth.admin.updateUserById(user.id, { password, email_confirm: true })
  if (error) fail(`Could not set the one-time password: ${error.message}. ${again}`)
  console.log(`The user ${email} exists (${user.id}): a new one-time password is set.`)
}
if (!profile) {
  const { error: pErr } = await admin.from('profiles').insert({
    id: user.id, org_id: org.id, email, full_name: fullName, role: 'platform_owner', must_reset_password: true,
  })
  if (pErr) fail(`Could not create the profile: ${pErr.message}. ${again}`)
}
// No role gives access by itself (P2-1): the administrator set as organisation-wide grants (keep in step with ADMIN_BASELINE in
// scripts/lib/demo.ts and scripts/create-dev-admin.mjs), then the full set of a super administrator (ruling P-1). Both only add what
// is missing, so a re-run is safe.
const ADMIN_BASELINE = [
  'cctv.live', 'cctv.playback', 'cctv.export', 'it.inventory.view', 'it.monitoring.view', 'it.monitoring.operate', 'wifi.inventory.view',
  'wifi.config.view_redacted', 'admin.users', 'admin.access', 'admin.inventory', 'admin.alerts', 'admin.audit.read',
]
const { data: g, error: gErr } = await admin.rpc('grant_access', {
  p_org: org.id, p_user: user.id, p_grants: ADMIN_BASELINE.map((capability) => ({ capability, scope_kind: 'organization' })), p_reason: 'First super administrator (install)',
})
if (gErr) fail(`The administrator exists, but the access could not be granted: ${gErr.message}. ${again}`)
const { data: o, error: oErr } = await admin.rpc('grant_platform_owner_all', { p_org: org.id, p_user: user.id })
if (oErr) fail(`The administrator exists, but the full set of rights could not be granted: ${oErr.message}. ${again}`)
const added = Number(g?.added ?? 0) + Number(o ?? 0)

if (resuming && !setPassword && added === 0) {
  console.log(`Already complete: ${email} (${user.id}) is the super administrator of ${org.name} with every right, and has chosen their own password. Nothing was changed.`)
  return
}
console.log(`Super administrator ${resuming ? 'completed' : 'created'}: ${email} (${user.id}), organisation ${org.name} (${added} right${added === 1 ? '' : 's'} added now).`)
if (!setPassword) console.log('Their own password is kept (they changed the one-time password already).')
else if (generated) {
  console.log('One-time password (shown once; it must be changed at the first sign-in, then the two-step code is set up):')
  console.log(password)
} else console.log(`The one-time password is the one in ${passwordEnv}; it must be changed at the first sign-in.`)
}

try {
  await main()
} catch (e) {
  if (!(e instanceof Stop)) throw e
  console.error(e.message)
  process.exitCode = 1
}
