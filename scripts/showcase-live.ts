// Keeps the showcase estate (npm run demo:showcase) alive while it is looked at or photographed. Everything listens on 127.0.0.1 only.
//
//   npm run demo:showcase:live                      runs until Ctrl+C
//   npm run demo:showcase:live -- --minutes=90      stops by itself after 90 minutes
//
// It runs, for the DEMO organisation only:
//   1. pretend NVRs (tests/helpers/fake-servers.ts: ISAPI with Digest login, channel status, recordings for the playback calendar) and
//      their video ports (RTSP Digest on the same connection, like a real NVR) for every NVR of the plan that is "up";
//   2. a TCP listener for every device that is "up" (a footfall counter's port is opened and closed every 75 s: flapping); the ports of
//      "down" devices and NVRs are never opened. The owner's running monitor worker (Release 1) checks these ports like any device;
//   3. the central monitoring (M-1) evaluation: the project's own engine (lib/central/worker.ts runCentralOrg) every 15 s under the
//      lease "central:showcase", for the DEMO organisation only, with probes that connect to 127.0.0.1 and nothing else (the owner's
//      worker process predates M-1 and does not run it);
//   4. the simulated agents' check-ins (lib/agent/simulator.ts through the real agent route handlers) every 4 minutes for the PCs that
//      are "live"; the "silent" PCs at the cut-off location stop checking in.
import net from 'node:net'
import path from 'node:path'
import { existsSync } from 'node:fs'

process.chdir(path.resolve(__dirname, '..'))
if (existsSync('.env.local')) process.loadEnvFile('.env.local')

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const log = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`)

async function main() {
  const minutesArg = process.argv.slice(2).find((a) => a.startsWith('--minutes='))
  const unknown = process.argv.slice(2).find((a) => !a.startsWith('--minutes='))
  if (unknown) throw new Error(`Unknown option "${unknown}". Use --minutes=N.`)
  const stopAt = minutesArg ? Date.now() + Number(minutesArg.slice('--minutes='.length)) * 60_000 : Infinity

  const { assertLocalStack, adminClient } = await import('../tests/setup/fixtures')
  assertLocalStack()
  const { serviceClient } = await import('../tests/setup/service-keys')
  const { startFakeNvr, startFakeRtsp, startFakeTcp } = await import('../tests/helpers/fake-servers')
  const S = await import('./lib/showcase')
  const A = await import('./lib/showcase-agent')
  const { DEMO_SLUG, isDemoOrg } = await import('./lib/demo')
  const { runCentralOrg } = await import('@/lib/central/worker')
  const { notProvidedRecordingHealth } = await import('@/lib/central/checks')

  const org = (await adminClient().from('organizations').select('id, slug, name').eq('slug', DEMO_SLUG).maybeSingle()).data
  if (!org || !isDemoOrg(org)) throw new Error('There is no showcase: run npm run demo:showcase first.')
  const state = A.readAgentState()
  if (!state || state.orgId !== org.id) throw new Error('The simulated agents do not belong to this demo organisation: run npm run demo:showcase -- --fresh.')

  const running: { close: () => Promise<void> }[] = []
  // 1. Pretend NVRs.
  for (const l of S.LOCATIONS) for (const r of l.nvrs) {
    if (!r.up) continue
    const statuses = Object.fromEntries(Array.from({ length: r.cameras }, (_, i) => [i + 1, !r.offlineChannels.includes(i + 1)]))
    running.push(await startFakeNvr({
      port: r.httpPort, username: S.DEMO_NVR_USER, password: S.DEMO_NVR_PASSWORD, statuses,
      channels: Array.from({ length: r.cameras }, (_, i) => ({ channel: i + 1, name: S.CAMERA_NAMES[i % S.CAMERA_NAMES.length], ip: `192.0.2.${100 + i}` })),
      recordings: S.demoRecordings(), searchPageSize: 50,
    }))
    running.push(await startFakeRtsp('needs-auth-same-connection', r.rtspPort, { username: S.DEMO_NVR_USER, password: S.DEMO_NVR_PASSWORD }))
  }
  // 2. Devices.
  const flap = new Map<number, { close: () => Promise<void> } | null>()
  for (const d of S.DEVICES) {
    if (d.port === null) continue
    if (d.behaviour === 'up' || d.behaviour === 'stale') running.push(await startFakeTcp(d.port))
    if (d.behaviour === 'flap') flap.set(d.port, await startFakeTcp(d.port))
  }
  const flapTimer = setInterval(async () => {
    for (const [port, s] of flap) {
      if (s) {
        await s.close()
        flap.set(port, null)
        log(`flapping device on port ${port}: off`)
      } else {
        flap.set(port, await startFakeTcp(port))
        log(`flapping device on port ${port}: on`)
      }
    }
  }, 75_000)
  log(`pretend NVRs and devices listening on 127.0.0.1 (${running.length + flap.size} ports); closed on purpose: ${S.closedPorts().length} ports`)

  // 3. Central monitoring for the DEMO organisation.
  const stalePorts = new Set(S.DEVICES.filter((d) => d.behaviour === 'stale').map((d) => d.port!))
  const passedOnce = new Set<number>()
  const certPorts = new Map(S.DEVICES.filter((d) => d.certDaysLeft !== undefined).map((d) => [d.port!, d.certDaysLeft!]))
  const loopback = (h: string) => h === '127.0.0.1' || h === '::1' || h === 'localhost'
  const connect = (port: number, timeoutMs: number) => new Promise<{ ok: boolean; error?: string }>((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port })
    const done = (r: { ok: boolean; error?: string }) => { s.destroy(); resolve(r) }
    s.setTimeout(timeoutMs, () => done({ ok: false, error: 'No answer in time.' }))
    s.once('connect', () => done({ ok: true }))
    s.once('error', (e: NodeJS.ErrnoException) => done({ ok: false, error: e.code === 'ECONNREFUSED' ? 'The port refused the connection.' : 'The connection failed.' }))
  })
  const probes = {
    tcp: async (host: string, port: number, timeoutMs: number) => {
      if (!loopback(host)) return { ok: false, error: 'This address cannot be used: it is a reserved or special network address.' }
      // The STALE access point: after its first pass its check can no longer run (the evidence then ages past its freshness).
      if (stalePorts.has(port) && passedOnce.has(port)) throw new Error('the check could not run (showcase)')
      const r = await connect(port, timeoutMs)
      if (r.ok && stalePorts.has(port)) passedOnce.add(port)
      return r
    },
    icmp: async (host: string) => (loopback(host) ? { ok: true } : { ok: false, error: 'No reply.' }),
    cert: async (host: string, port: number) => {
      const days = certPorts.get(port)
      if (!loopback(host) || days === undefined) return { ok: false as const, error: 'The connection failed.' }
      return { ok: true as const, validTo: new Date(Date.now() + days * 86_400_000 + 3_600_000).toISOString() }
    },
    recording: notProvidedRecordingHealth,
  }
  const LEASE = 'central:showcase'
  let lastReport = 0
  let lastOwnTick = 0
  const centralTick = async () => {
    const mw = serviceClient('monitor_worker', { realRun: true })
    const rpc = (fn: string, args: Record<string, unknown>) => mw.rpc(fn as never, args as never) as never
    const got = await mw.rpc('worker_acquire_lease' as never, { p_name: LEASE, p_holder: S.SHOWCASE_HOLDER, p_ttl_sec: 60, p_holder_info: { showcase: true } } as never)
    const row = ((got.data ?? []) as { acquired: boolean; fencing_token: number | null }[])[0]
    if (got.error || !row?.acquired || row.fencing_token === null) {
      log(`central lease not taken: ${got.error?.message ?? 'held by another process'}`)
      return
    }
    const token = Number(row.fencing_token)
    const r = await runCentralOrg({ rpc, lease: { name: LEASE, token: () => token }, probes, log: (e: Record<string, unknown>) => (e.event === 'central_topology_issues' ? log(JSON.stringify(e)) : undefined) } as never, org.id)
    if (Date.now() - lastReport > 120_000) {
      lastReport = Date.now()
      log(`central tick: ${JSON.stringify(r)}`)
    }
  }

  // 4. Agents.
  const pcs = state.pcs.map((s) => ({ s, plan: S.PCS.find((p) => p.name === s.name)! })).filter((x) => x.plan.presence === 'live' && x.s.disk)
  const agentRound = async () => {
    let ok = 0
    for (const x of pcs) {
      const sim = A.newSim(x.plan, x.s.disk!)
      const res = await sim.checkin({ doc: A.telemetryFor(x.plan, 'health'), kind: 'health' }).catch(() => [])
      if (res.some((r) => r.status === 200)) ok++
      x.s.disk = sim.disk
    }
    A.writeAgentState(state)
    log(`agent check-ins: ${ok} of ${pcs.length} accepted`)
  }

  let stopping = false
  const stop = async () => {
    if (stopping) return
    stopping = true
    clearInterval(flapTimer)
    await Promise.allSettled([...running, ...[...flap.values()].filter(Boolean) as { close: () => Promise<void> }[]].map((s) => s.close()))
    log('stopped; the central lease runs out by itself within a minute')
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.on(signal, () => void stop())

  await agentRound()
  let nextAgents = Date.now() + 240_000
  while (!stopping && Date.now() < stopAt) {
    const t0 = Date.now()
    try {
      // A worker with the M-1 loop (lease "central") already evaluates every organisation, the DEMO one included, with its real
      // probes (which reach only the 127.0.0.1 ports above): then this script does not evaluate as well.
      // Holding the lease is not enough (a dev worker without its monitor_worker key holds it but every tick fails): the DEMO
      // organisation must have been evaluated by someone else within the last minute.
      const { data: real } = await adminClient().from('worker_leases').select('lease_until, released_at').eq('name', 'central').maybeSingle()
      const { data: ev } = await adminClient().from('mon_eval').select('last_evaluated_at').eq('org_id', org.id).maybeSingle()
      const evaluatedByOther = !!ev?.last_evaluated_at && Date.now() - Date.parse(ev.last_evaluated_at) < 60_000 && Date.now() - lastOwnTick > 60_000
      const workerRunsCentral = !!real && !real.released_at && Date.parse(real.lease_until) > Date.now() && evaluatedByOther
      if (workerRunsCentral) {
        if (Date.now() - lastReport > 300_000) {
          lastReport = Date.now()
          log('central monitoring is run by the worker (lease "central"); this script only keeps the pretend devices and agents alive')
        }
      } else {
        await centralTick()
        lastOwnTick = Date.now()
      }
    } catch (e) {
      log(`central tick failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (Date.now() >= nextAgents) {
      nextAgents = Date.now() + 240_000
      await agentRound().catch((e) => log(`agent round failed: ${e instanceof Error ? e.message : String(e)}`))
    }
    await sleep(Math.max(1000, 15_000 - (Date.now() - t0)))
  }
  await stop()
}

main().catch((e) => {
  console.error(e instanceof Error ? (e.stack ?? e.message) : String(e))
  process.exitCode = 1
})
