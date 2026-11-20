'use client'

import { useActionState } from 'react'
import { uploadBrandingAssetAction, type FormState } from '@/lib/actions/admin/branding'
import { OfflineNotice, useOnline } from '@/components/admin/branding/OfflineNotice'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'

// W-1: upload an approved picture (PNG, JPEG or BMP, at most 10 MB), as a new image or as the next version of one already in the
// library. The server checks the content (not only the name), the size and the dimensions, refuses animated or polyglot files and
// removes the metadata; the reason of a refusal is shown in plain words.
export function AssetUploadForm({ families }: { families: { id: string; name: string; version: number }[] }) {
  const [state, action, pending] = useActionState<FormState, FormData>(uploadBrandingAssetAction, {})
  const online = useOnline()
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" aria-label="Upload a picture">
      <div className="space-y-1.5 lg:col-span-2">
        <Label htmlFor="branding-file">Picture (PNG, JPEG or BMP, at most 10 MB)</Label>
        <Input id="branding-file" name="file" type="file" accept=".png,.jpg,.jpeg,.bmp,image/png,image/jpeg,image/bmp" required />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="branding-name">Name</Label>
        <Input id="branding-name" name="name" maxLength={120} placeholder="For example: Diwali 2026 wallpaper" />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="branding-family">New image or new version of</Label>
        <Select id="branding-family" name="family_id" defaultValue="">
          <option value="">A new image</option>
          {families.map((f) => <option key={f.id} value={f.id}>{f.name} (now version {f.version})</option>)}
        </Select>
      </div>
      <div className="space-y-2 sm:col-span-2 lg:col-span-4">
        <OfflineNotice />
        <Button type="submit" disabled={pending || !online}>{pending ? 'Checking and uploading…' : 'Upload'}</Button>
        {state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
        {state.done && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-300">{state.done}</p>}
        <p className="text-xs text-muted-foreground">
          A custom screensaver (.scr) is a program, not a picture: it cannot be uploaded in this release (it needs the signing
          authority that comes with a later package). Use a Windows screensaver, or the Photos slideshow of uploaded pictures, in a policy.
        </p>
      </div>
    </form>
  )
}
