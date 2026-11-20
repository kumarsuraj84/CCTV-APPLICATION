// F-1: the worker's fleet loop. Its own worker lease 'fleet' (separate from the monitor's lease 'monitor', D-8): exactly one worker
// drives fleet rollouts; a second one waits and takes over when the first stops renewing. Every database write of a cycle carries the
// lease's fencing token (fleet_worker_* functions call worker_fence), and the engine's offers carry the engine's own offering lease.
import type { WorkerLease } from '@/lib/monitor/lease'
import { runFleetCycle, type CycleReport, type FleetWorkerDeps } from '@/lib/fleet/worker'

export const FLEET_CYCLE_MS = 10_000

export function startFleetLoop(o: {
  lease: WorkerLease
  deps: Omit<FleetWorkerDeps, 'lease'>
  everyMs?: number
  log: (e: Record<string, unknown>) => void
  onCycle?: (r: CycleReport) => void
}): { stop(): Promise<void> } {
  let stopped = false
  let busy = false
  let renewing: AbortController | null = null
  const tick = async () => {
    if (busy || stopped) return
    busy = true
    try {
      if (o.lease.token() === null) {
        const a = await o.lease.tryAcquire()
        if (a.result !== 'acquired') return
        o.log({ event: 'fleet_lease_acquired', lease: o.lease.name, epoch: a.token })
        renewing?.abort()
        renewing = new AbortController()
        void o.lease.keepRenewing(renewing.signal, (ms, signal) => new Promise((resolve, reject) => {
          const t = setTimeout(resolve, ms)
          signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('stopped')) }, { once: true })
        }))
      }
      const fence = o.lease.fence()
      const r = await runFleetCycle({ ...o.deps, lease: { name: fence.name, token: () => fence.token() } })
      o.onCycle?.(r)
      if (r.offered || r.reports || r.requests || r.sign_failed) o.log({ event: 'fleet_cycle', ...r })
    } catch (e) {
      o.log({ event: 'fleet_cycle_failed', error: e })
    } finally {
      busy = false
    }
  }
  const timer = setInterval(() => void tick(), o.everyMs ?? FLEET_CYCLE_MS)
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
