import { asAgentDb, handleArtifact } from '@/lib/agent/service'
import { logger } from '@/lib/observability/logger'
import { sharedLimiter } from '@/lib/rate-limit-shared'
import { createAgentClient } from '@/lib/supabase/service-clients'

// F-1: an enrolled PC downloads the approved package of one of ITS live signed commands by SHA-256 (Authorization: Bearer
// <endpoint-id>.<secret>). Anything else is 404. Machine to server: no browser session, no cookie. The work is lib/agent/service.ts
// (handleArtifact); the PC verifies the SHA-256 again before staging it in its administrators-only folder.

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function POST(request: Request) {
  return handleArtifact(request, { db: () => asAgentDb(createAgentClient()), limiter: sharedLimiter(), log: (entry) => logger.info(entry) })
}
