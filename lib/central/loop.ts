// M-1: the worker's central monitoring loop. Its own worker lease 'central' (separate from 'monitor' and 'fleet', D-8): exactly one
// worker evaluates; a second waits and takes over when the first stops renewing (20 s). Every write of a tick is fenced in the database.
import type { WorkerLease } from '@/lib/monitor/lease'
import { CENTRAL_TICK_MS, pruneCentral, runCentralTick, type CentralDeps, type TickReport } from '@/lib/central/worker'

export const CENTRAL_PRUNE_EVERY_MS = 60 * 60_000

export function startCentralLoop(o: {
  lease: WorkerLease
  deps: Omit<CentralDeps, 'lease'>
  everyMs?: number
  log: (e: Record<string, unknown>) => void
  onTick?: (r: TickReport[]) => void
}): { stop(): Promise<void> } {
  let stopped = false
  let busy = false
  let renewing: AbortController | null = null
  let lastPrune = 0
  const tick = async () => {
    if (busy || stopped) return
    busy = true
    try {
      if (o.lease.token() === null) {
        const a = await o.lease.tryAcquire()
        if (a.result !== 'acquired') return
        o.log({ event: 'central_lease_acquired', lease: o.lease.name, epoch: a.token })
        renewing?.abort()
        renewing = new AbortController()
        void o.lease.keepRenewing(renewing.signal, (ms, signal) => new Promise((resolve, reject) => {
          const t = setTimeout(resolve, ms)
          signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('stopped')) }, { once: true })
        }))
      }
      const fence = o.lease.fence()
      const deps: CentralDeps = { ...o.deps, lease: { name: fence.name, token: () => fence.token() } }
      const r = await runCentralTick(deps)
      o.onTick?.(r)
      const busyOrgs = r.filter((x) => x.checksRun || x.devicesWritten || x.opened || x.closed || x.released)
      if (busyOrgs.length) o.log({ event: 'central_tick', orgs: r.length, checks: busyOrgs.reduce((s, x) => s + x.checksRun, 0), devices: busyOrgs.reduce((s, x) => s + x.devicesWritten, 0), opened: busyOrgs.reduce((s, x) => s + x.opened, 0), closed: busyOrgs.reduce((s, x) => s + x.closed, 0), ms: Math.max(0, ...r.map((x) => x.ms)) })
      if (Date.now() - lastPrune > CENTRAL_PRUNE_EVERY_MS) {
        lastPrune = Date.now()
        o.log({ event: 'central_pruned', ...(await pruneCentral(deps)) })
      }
    } catch (e) {
      o.log({ event: 'central_tick_failed', error: e })
    } finally {
      busy = false
    }
  }
  const timer = setInterval(() => void tick(), o.everyMs ?? CENTRAL_TICK_MS)
  timer.unref?.()
  void tick()
  return {
    async stop() {
      stopped = true
      clearInterval(timer)
      renewing?.abort()
      await o.lease.release()
    },
  }
}
