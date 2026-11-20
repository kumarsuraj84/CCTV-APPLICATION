import { asAgentDb, handleEnrol } from '@/lib/agent/service'
import { logger } from '@/lib/observability/logger'
import { sharedLimiter } from '@/lib/rate-limit-shared'
import { createAgentClient } from '@/lib/supabase/service-clients'

// E-1: a Windows PC enrols once with a single-use token an administrator made (docs/drishti/agent-enrolment.md). Machine to server:
// no browser session, no cookie is read (the proxy removes them; tests/unit/agent-routes.test.ts). The work is lib/agent/service.ts.

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function POST(request: Request) {
  return handleEnrol(request, { db: () => asAgentDb(createAgentClient()), limiter: sharedLimiter(), log: (entry) => logger.info(entry) })
}

