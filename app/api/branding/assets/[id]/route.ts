import { mfaGateOf, getCurrentProfile } from '@/lib/auth/profile'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'

export const dynamic = 'force-dynamic'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', bmp: 'image/bmp' }

// W-1: the preview of one branding image on the branding screens, for a signed-in person who finished signing in. Whether they may see
// it is decided by the database AS THE PERSON (row-level security on branding_assets: their organisation, and the IT view or
// admin.inventory); only then are the bytes read (the blob table is the database's and the service key's alone). Never public: anyone
// else gets the same 404 as for an image that does not exist. Reads only. The PCs get their images from /api/agent/asset instead.
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const notFound = () => Response.json({ error: 'Not found.' }, { status: 404, headers: { 'Cache-Control': 'no-store' } })
  if (!UUID.test(id)) return notFound()
  const profile = await getCurrentProfile()
  if (!profile || !profile.is_active || profile.must_reset_password || mfaGateOf(profile) !== 'ok') return notFound()
  const rls = await createClient()
  const { data: asset } = await rls.from('branding_assets').select('id, org_id, format, sha256').eq('id', id).maybeSingle()
  if (!asset || asset.org_id !== profile.org_id) return notFound()
  const { data: blob } = await createAdminClient().from('branding_asset_blobs').select('bytes').eq('asset_id', asset.id).eq('org_id', profile.org_id).maybeSingle()
  if (!blob) return notFound()
  // PostgREST answers bytea as "\x" + hex.
  const raw = String((blob as { bytes: string }).bytes)
  const bytes = Buffer.from(raw.startsWith('\\x') ? raw.slice(2) : raw, 'hex')
  return new Response(new Uint8Array(bytes), {
    headers: {
      'Content-Type': TYPES[asset.format] ?? 'application/octet-stream',
      'Content-Length': String(bytes.length),
      'Cache-Control': 'private, max-age=300',
      'Content-Disposition': 'inline',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      ETag: `"${asset.sha256}"`,
    },
  })
}