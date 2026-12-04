// DW-2: creates the FIRST super administrator of a new production installation (install-citykart.md step A9), through the app's own
// API site (SUPABASE_URL) with the service_role key, both read from the web app's env file. Refuses when a super administrator exists
// already (the others are made in the app, Admin > Users). The organisation is created when it does not exist yet (a new database has
// none). The password is a ONE-TIME password: the person must choose their own at the first sign-in (must_reset_password), and then
// sets up the two-step code.
//
//   node scripts/create-first-admin.mjs --env-file <ConfigDir>\web.env --email it.admin@citykart.example --name "IT Admin"
//        [--org-name CityKart] [--org-slug citykart] [--password-env NAME] [--dry-run]
//
// --password-env NAME: the one-time password from that environment variable (nothing printed); without it one is generated and
// printed ONCE (hand it over in person; it stops working at the first sign-in). Nothing else is printed but names and ids.
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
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
process.loadEnvFile(envFile)
const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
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

const { data: owners, error: ownersErr } = await admin.from('profiles').select('id').eq('role', 'platform_owner').limit(1)
if (ownersErr) fail(`The database does not answer through ${url}: ${ownersErr.message}`)
if (owners.length > 0) fail('A super administrator exists already: make further administrators in the app (Admin > Users). Nothing was changed.')

let { data: org } = await admin.from('organizations').select('id, name').eq('slug', orgSlug).maybeSingle()
if (args.includes('--dry-run')) {
  console.log(`Dry run (nothing written): would ${org ? `use the organisation ${org.name}` : `create the organisation ${orgName} (${orgSlug})`}, create ${email} as super administrator with a one-time password, and grant the full set of rights.`)
  return
}
if (!org) {
  const { data: made, error } = await admin.from('organizations').insert({ name: orgName, slug: orgSlug, is_owner: true }).select('id, name').single()
  if (error || !made) fail(`Could not create the organisation: ${error?.message ?? 'unknown error'}`)
  org = made
  console.log(`Created the organisation ${org.name} (${org.id}).`)
}

const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true })
if (error || !data.user) fail(`Could not create the user: ${error?.message ?? 'unknown error'}`)
const { error: pErr } = await admin.from('profiles').insert({
  id: data.user.id, org_id: org.id, email, full_name: fullName, role: 'platform_owner', must_reset_password: true,
})
if (pErr) {
  await admin.auth.admin.deleteUser(data.user.id)
  fail(`Could not create the profile (the user was removed again): ${pErr.message}`)
}
// No role gives access by itself (P2-1): the administrator set as organisation-wide grants (keep in step with ADMIN_BASELINE in
// scripts/lib/demo.ts and scripts/create-dev-admin.mjs), then the full set of a super administrator (ruling P-1).
const ADMIN_BASELINE = [
  'cctv.live', 'cctv.playback', 'cctv.export', 'it.inventory.view', 'it.monitoring.view', 'it.monitoring.operate', 'wifi.inventory.view',
  'wifi.config.view_redacted', 'admin.users', 'admin.access', 'admin.inventory', 'admin.alerts', 'admin.audit.read',
]
const { error: gErr } = await admin.rpc('grant_access', {
  p_org: org.id, p_user: data.user.id, p_grants: ADMIN_BASELINE.map((capability) => ({ capability, scope_kind: 'organization' })), p_reason: 'First super administrator (install)',
})
if (gErr) fail(`The administrator was created, but the access could not be granted: ${gErr.message}`)
const { error: oErr } = await admin.rpc('grant_platform_owner_all', { p_org: org.id, p_user: data.user.id })
if (oErr) fail(`The administrator was created, but the full set of rights could not be granted: ${oErr.message}`)

console.log(`Super administrator created: ${email} (${data.user.id}), organisation ${org.name}.`)
if (generated) {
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
