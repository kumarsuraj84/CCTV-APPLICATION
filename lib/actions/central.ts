'use server'

import { revalidatePath } from 'next/cache'
import { cancelWindow, createWindow, saveCheck, setDependency, zonedToUtc, type WindowInput } from '@/lib/central/admin'
import { CHECK_KINDS, DEFAULTS, PARAM_BOUNDS, type CheckKind } from '@/lib/central/types'
import { requireFreshMonitoring } from '@/lib/auth/fresh'
import { refusalFor } from '@/lib/rate-limit-shared'
import { createClient } from '@/lib/supabase/server'

// M-1: central monitoring changes. Each needs an administrative role AND admin.inventory AND a fresh sign-in (the one guard,
// lib/auth/fresh.ts; tests/unit/fresh-auth-guard.test.ts lists them as must-be-guarded), counts against the administration limits, and
// is then done AS THE PERSON (their own client): the database checks admin.inventory at the scope, the sign-in time, and audits.

export type CentralActionResult = { ok?: boolean; error?: string }
export type WindowFormState = { error?: string; ok?: boolean }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const int = (v: FormDataEntryValue | null, fallback: number) => {
  const n = Number(String(v ?? '').trim())
  return String(v ?? '').trim() === '' || !Number.isFinite(n) ? fallback : Math.trunc(n)
}

export async function saveCheckAction(formData: FormData): Promise<CentralActionResult> {
  const g = await requireFreshMonitoring()
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  const assetId = String(formData.get('asset_id') ?? '')
  const kind = String(formData.get('kind') ?? '') as CheckKind
  if (!UUID.test(assetId)) return { error: 'Device not found.' }
  if (!(CHECK_KINDS as readonly string[]).includes(kind)) return { error: 'Unknown check.' }
  const d = DEFAULTS[kind]
  const params: Record<string, number> = {}
  for (const key of Object.keys(PARAM_BOUNDS[kind])) {
    const raw = String(formData.get(`param_${key}`) ?? '').trim()
    if (raw !== '') params[key] = Number(raw)
  }
  const res = await saveCheck(await createClient(), {
    assetId, kind, enabled: formData.get('enabled') === 'on', intervalSec: int(formData.get('interval_sec'), d.intervalSec), timeoutMs: int(formData.get('timeout_ms'), d.timeoutMs),
    freshnessSec: int(formData.get('freshness_sec'), d.freshnessSec), openAfter: int(formData.get('open_after'), d.openAfter), closeAfter: int(formData.get('close_after'), d.closeAfter), params,
  })
  revalidatePath('/devices/setup')
  return res.ok ? { ok: true } : { error: res.error }
}

export async function setDependencyAction(childId: string, parentId: string | null): Promise<CentralActionResult> {
  const g = await requireFreshMonitoring()
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  if (!UUID.test(String(childId)) || (parentId !== null && !UUID.test(String(parentId)))) return { error: 'Device not found.' }
  const res = await setDependency(await createClient(), String(childId), parentId)
  revalidatePath('/devices/setup')
  return res.ok ? { ok: true } : { error: res.error }
}

export async function createWindowAction(_prev: WindowFormState, formData: FormData): Promise<WindowFormState> {
  const g = await requireFreshMonitoring()
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  const scope = String(formData.get('scope') ?? '')
  const m = /^(asset|location|cluster|region):([0-9a-f-]{36})$/.exec(scope)
  if (!m || !UUID.test(m[2])) return { error: 'Choose what the window covers.' }
  const timezone = String(formData.get('timezone') ?? '').trim()
  const reason = String(formData.get('reason') ?? '').trim()
  const base = { scopeKind: m[1] as WindowInput['scopeKind'], scopeId: m[2], includeDependants: formData.get('include_dependants') === 'on', timezone, reason }
  let input: WindowInput
  if (formData.get('kind') === 'weekly') {
    const weekdays = formData.getAll('weekdays').map((x) => Number(x)).filter((x) => Number.isInteger(x) && x >= 1 && x <= 7)
    const startTime = String(formData.get('start_time') ?? '')
    if (!/^\d{2}:\d{2}$/.test(startTime)) return { error: 'Give the start time as hours and minutes.' }
    input = { ...base, kind: 'weekly', weekdays, startTime, durationMinutes: int(formData.get('duration_minutes'), 0), validFrom: String(formData.get('valid_from') ?? ''), validUntil: String(formData.get('valid_until') ?? '') }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.validFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(input.validUntil)) return { error: 'Give the dates the window is valid between.' }
  } else {
    // The times are typed as local times in the chosen time zone; the instant is stored.
    const startsAt = zonedToUtc(String(formData.get('starts_local') ?? ''), timezone)
    const endsAt = zonedToUtc(String(formData.get('ends_local') ?? ''), timezone)
    if (!startsAt || !endsAt) return { error: 'Give the start and end as dates and times, and a time zone.' }
    input = { ...base, kind: 'once', startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() }
  }
  const res = await createWindow(await createClient(), input)
  revalidatePath('/devices/maintenance')
  return res.ok ? { ok: true } : { error: res.error }
}

export async function cancelWindowAction(windowId: string, note: string): Promise<CentralActionResult> {
  const g = await requireFreshMonitoring()
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  if (!UUID.test(String(windowId))) return { error: 'Window not found.' }
  const res = await cancelWindow(await createClient(), String(windowId), String(note ?? '').trim().slice(0, 300) || null)
  revalidatePath('/devices/maintenance')
  return res.ok ? { ok: true } : { error: res.error }
}
