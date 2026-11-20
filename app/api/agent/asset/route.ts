import { asAgentDb, handleAsset } from '@/lib/agent/service'
import { logger } from '@/lib/observability/logger'
import { sharedLimiter } from '@/lib/rate-limit-shared'
import { createAgentClient } from '@/lib/supabase/service-clients'

// W-1: an enrolled PC downloads one wallpaper / slideshow image by its SHA-256 (Authorization: Bearer <endpoint-id>.<secret>). Only an
// image of the PC's OWN resolved policy version is served; anything else is 404. Machine to server: no browser session, no cookie.
// The work is lib/agent/service.ts (handleAsset); the PC verifies the SHA-256 again before it stages the file.

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function POST(request: Request) {
  return handleAsset(request, { db: () => asAgentDb(createAgentClient()), limiter: sharedLimiter(), log: (entry) => logger.info(entry) })
}