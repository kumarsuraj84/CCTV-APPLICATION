import { asAgentDb, handleCheckin } from '@/lib/agent/service'
import { logger } from '@/lib/observability/logger'
import { sharedLimiter } from '@/lib/rate-limit-shared'
import { createAgentClient } from '@/lib/supabase/service-clients'

// E-1: an enrolled PC checks in (Authorization: Bearer <endpoint-id>.<secret>) and sends validated telemetry; the answer carries the
// next interval, whether a full inventory is due, an optional new credential (shown once) and the reserved, always empty `commands`
// (signed commands come with E-2; a device credential can never create or approve one). Machine to server: no browser session, no
// cookie. The work is lib/agent/service.ts.

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function POST(request: Request) {
  return handleCheckin(request, { db: () => asAgentDb(createAgentClient()), limiter: sharedLimiter(), log: (entry) => logger.info(entry) })
}

