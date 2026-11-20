import { PolicyEditor } from '@/components/admin/branding/PolicyEditor'
import { PageHeader } from '@/components/ui/PageHeader'
import { requireAdministration } from '@/lib/auth/profile'
import { listAssets } from '@/lib/branding/queries'
import { scopeCatalogue } from '@/lib/branding/scopes'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'

export const metadata = { title: 'New branding policy' }

// W-1: a new wallpaper / screensaver policy at one scope (administrative role and admin.inventory; publishing asks for a fresh sign-in).
export default async function NewBrandingPolicyPage() {
  const profile = await requireAdministration('admin.inventory')
  const rls = await createClient()
  const [assets, cat] = await Promise.all([listAssets(rls), scopeCatalogue(createAdminClient(), profile.org_id)])
  return (
    <div className="space-y-4">
      <PageHeader title="New branding policy" description="Where it applies, what it sets, and how strictly." breadcrumbs={[{ label: 'Wallpaper and screensaver', href: '/admin/branding' }, { label: 'New policy' }]} />
      <div className="rounded-xl border bg-card p-4">
        <PolicyEditor
          policy={null}
          initial={null}
          scopes={cat.options.filter((o) => !o.archived).map((o) => ({ kind: o.kind, id: o.id, label: o.label }))}
          assets={assets.filter((a) => !a.archived_at).map((a) => ({ id: a.id, name: a.name, version: a.version, width: a.width, height: a.height }))}
        />
      </div>
    </div>
  )
}