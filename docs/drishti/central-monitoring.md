# Central IT monitoring (package M-1)

Release 2, package M-1. Tells an IT person the truth without crying wolf: per location and per device, OK / NOT OK / UNKNOWN / STALE /
MAINTENANCE, each with a reason and the time of its evidence, and outages correlated so that one cause is one incident in the topologies
and timings the seeded tests cover (section 4 rule 9 states which; nothing more is claimed).

Code: `lib/central/` (pure engine, worker tick, queries, person calls), `lib/actions/central.ts`, `components/central/`, pages under
`app/(app)/devices/` (`/devices` upgraded, `incidents`, `availability`, `maintenance`, `setup`), worker wiring in `services/worker/index.ts`.
Database: `supabase/migrations/20261021000061_m1_central_monitoring.sql` (+ rollback `supabase/rollback/20261021000061_m1_central_monitoring_rollback.sql`).
Tests: `tests/unit/central-engine.test.ts`, `tests/integration/central-monitoring-db.test.ts`, `tests/integration/central-monitoring-perf.test.ts`.

The Release 1 monitor (device ping, NVR and camera checks, `check_state`, `outages`, uptime) is unchanged and keeps running under its own
lease `monitor`. CCTV streaming is not touched.

## 1. Model

| Table | What it holds | Written by |
|---|---|---|
| `mon_checks` | One check of one kind on one device: enabled flag, interval, timeout, freshness window, failures to open, successes to close, bounded parameters | the person (`mon_check_save`) |
| `mon_check_state` | The state machine's row per check: confirmed state, reason, evidence time, counters, last outcome, next run, back-off step | the worker (`mon_worker_apply`) |
| `mon_results` | Evidence history (outcome, plain detail, duration) | the worker |
| `mon_device_state` | The evaluated device: state, shown state, cause, reason, evidence time, fresh-until, suppressed-by root and via parent, maintenance window, per-check summary | the worker |
| `mon_periods` | The shown state of each device over time (availability) | the worker |
| `mon_eval`, `mon_eval_gaps` | When each organisation was last evaluated; silences longer than 3 minutes | the worker |
| `mon_incidents` | One open incident per root cause, alert state (alerting / held / none), affected counts and a sample of 50 | the worker |
| `mon_windows` | Maintenance windows (scope, IANA time zone, one-off or weekly, expiry) | the person (`mon_window_create`, `mon_window_cancel`) |

Dependencies reuse the existing inventory: `asset_dependencies` (kind `network`; the editor writes it through `mon_dependency_set`) and
`locations.uplink_asset_id` (the location's WAN / SD-WAN edge / router: the implicit parent of every device of the location without an
explicit parent).

Check kinds: `reachability` (TCP connect to the configured or registered port, else ping: exactly the existing monitor's probes),
`agent_heartbeat` (E-1 check-in freshness), `disk_free`, `pending_reboot`, `patch_age` (from the agent's latest `metrics` and `updates`
telemetry, each with its own collection time), `cert_expiry` (TLS handshake to a registered host:port, reads the end date only), and
`recording_health` (NVRs: an integration hook for package C-1, see section 7).

## 2. State semantics

| Shown | Meaning | Reason and time |
|---|---|---|
| OK | Every enabled check of the device passed and its evidence is inside its freshness window | the oldest check's evidence time |
| NOT OK | A check ran and failed `open_after` times in a row (hysteresis) | the failure, its time |
| UNKNOWN | No evidence: never checked, no check enabled, the check cannot run (no address, no agent data, no provider), the agent never checked in, or **suppressed by a parent** (cause `parent`: not reachable while the device it depends on is NOT OK) | what is missing; for a suppressed device the root cause and its evidence |
| STALE | The last evidence is older than the check's freshness window (shown with its age and the last known state); or the evaluation itself has not run for 3 minutes (every device, at read time) | age and limit |
| MAINTENANCE | Inside an active maintenance window; the underlying state is still recorded and shown next to it | the window |

Device state from its checks (`deviceOwnState`): reachability NOT OK is NOT OK with cause **host**; otherwise an agent check-in NOT OK is
NOT OK with cause **agent** ("agent not checking in while the host answers": a different cause from a host that is down; when both fail,
the host explains the silent agent); any other NOT OK is cause **check**; otherwise the worst of STALE > UNKNOWN > OK.

The read side decides too: `mon_dashboard` turns an OK / NOT OK whose `fresh_until` passed into STALE, and shows every device STALE when
`mon_eval.last_evaluated_at` is older than 3 minutes, so a stopped worker can never leave old states looking current.

## 3. The per-check state machine (`lib/central/state-machine.ts`)

- pass: unknown -> OK at once; NOT OK -> OK after `close_after` passes in a row; OK stays OK.
- fail: OK or UNKNOWN -> NOT OK after `open_after` failures in a row; until then the state is kept and the reason says "1 of 3 failures".
- error (the check could not run): no evidence either way; state and counters unchanged; a never-checked check stays UNKNOWN with the reason.
  Exception (review finding 11): when the source of the evidence is gone (no enrolled agent any more) the state is dropped to UNKNOWN at once.
- The evidence time moves only with a result that agrees with the resulting state, so a state kept while the opposite results are counted
  ages and turns STALE if that lasts longer than the freshness window.
- Flapping is suppressed by the hysteresis (`open_after`, `close_after`: 1 to 10 each, per check).
- Scheduling: next run after the interval with a jitter of up to 10 % either way; back-off (x2, x4 at most) only once a NOT OK is confirmed
  or while the check cannot run, reset by a pass (the failures that open a NOT OK are counted at the normal pace). Review finding 2: a
  backed-off run is never later than its evidence + freshness - one interval's jitter - one tick, so a continuing failure never turns
  STALE between runs.

Bounds (code and database, migration 0062): interval 30 s to 24 h; timeout 0.5 to 30 s and shorter than the interval; freshness 60 s to 7
days and **at least twice the interval**; parameters only those of the kind, integers within their bounds (`PARAM_BOUNDS`).

## 4. Correlation rules (`lib/central/correlate.ts`)

The rules take real timing into account (review finding 1): checks of a parent and of the devices behind it run independently, with jitter,
so in any one tick some children may already be confirmed NOT OK while their parent is still counting its failures, or (at recovery) the
parent may be OK again while its children are still backed off. No alerting decision is taken from such a partial view.

1. **Topology.** Parents = explicit network dependencies; a device without one depends on its location's uplink (not the uplink itself).
   Edges that would close a cycle are refused: explicit ones by the database (`asset_dependencies_no_cycle`, and `mon_dependency_set`
   follows uplinks too), implicit ones by the engine (dropped and logged as `central_topology_issues`). Order never matters (ids sorted).
   Only `network` dependencies are evaluated; `power` and `recording` dependencies are recorded in the inventory but NOT evaluated.
2. **Down.** A device is DOWN when its own state is NOT OK with cause host.
3. **What a parent can explain.** A host or agent problem, or the absence of current evidence (UNKNOWN, STALE). A device's own check
   failures (disk, restart, patch age, certificate, recording) are never hidden behind a parent (review finding 5): they stay their own roots.
4. **Suppressed by parent, or by a common cause** (round 3, review P-2; a rule about COINCIDENCE since round 4, review R3-1..R3-3).
   A device with an explainable problem and a DOWN ancestor (any level, any parent) is UNKNOWN, cause parent, `suppressed_by` = its root,
   `suppressed_via` = the nearest DOWN parent. The **common-cause rule** (simplified in round 5: one rule, invariants G1-G5 written at the
   top of `evaluate()`; the round-3/4 special cases "busiest window", "late join" and "intermittent group" are gone) counts in UNITS,
   bottom-up: each direct child of a parent is one unit (the child, or its whole subtree when it is a parent itself). A unit is troubled
   when its reachability or agent check failed within the last 5 minutes, or within its own interval for a slow check (`last_fail_at`),
   or when its subtree is a common cause itself. Each device carries when its current failure episode began (`fail_since`; failures less
   than the hold limit apart are one episode, and so are failures of a device that has, or is behind, an open incident). Troubled units
   form RUNS: sorted by start, a unit joins the run before it when it started at most 3 minutes plus its own detection time (its slowest
   reachability or agent interval x 1.2) after the previous one. Then:
   - **G1 forming.** Behind a parent with no live incident, the largest run is one common cause when it has at least 3 units, at least half
     of the parent's units, at least 3 units with evidence (confirmed NOT OK with cause host or agent, or failing on and off for 3 minutes
     or more: a lossy link) and at least one confirmed unit. A short blip that confirms nothing groups nothing.
   - **G2 home.** Behind a parent with a LIVE open incident (its cause is common, or its root is DOWN, in doubt or still in its failure
     episode), every run that began with that incident (from the hold limit + 3 minutes before it opened to 3 minutes after) belongs to it,
     whatever its size, and so does any later run that is a common cause by itself, and every run while the incident's devices are on and
     off (a quarter of them passed their last run: packet loss). A fresh failure later behind a group that is hard down (three PCs switched
     off, a fourth dies later) is its own incident. A unit with an open incident of its own, or counted "not back" under a recovered root,
     stays what it is; a device whose own incident began more than the hold limit + 3 minutes before the root that would now explain it
     keeps its own incident (a switch dead 20 minutes before the WAN cut: R4-5).
   - **G3 waiting.** A root candidate in a forming run (at least 3 troubled units, no group yet) waits for the group, for at most the hold
     limit. A candidate whose ancestors have no reachability check waits 3 minutes + one tick (R4-2: the settle time is never 0 when a
     parent could explain it), so the devices behind an unchecked switch can form their group first.
   - a device without a check, or whose check cannot run, never forms or joins a group, and is never counted as "did not come back".
   The root of a device is the topmost of an unbroken chain, walking up from it, of DOWN ancestors, common-cause ancestors whose group it
   belongs to, and ancestors directly above such a root whose own failure began with it (a WAN that flaps, loses packets or cannot be
   verified, above a core switch that is down: one incident, on the WAN). A parent above a confirmed DOWN root takes it over only when it is
   DOWN itself, has failing evidence that began with it, or is a common cause of at least 3 units (of which that root is one) that started
   together; failures that did not start together are separate incidents. A root that is not DOWN is a **grouped root**: its incident has
   cause `common` ("N devices behind X failing together (common cause; X itself answers / is not checked / cannot be verified / ...)"; a
   root later confirmed DOWN is recorded as `host` and stays so while it flaps or recovers, G5), and it waits for its ancestors' fresh results and the settle
   time like any candidate (rule 7). An open incident of a device is merged into a group only once the group's incident exists; a group incident whose devices are now
   explained by a root above it (the WAN went down during a lossy spell at the core switch) is merged into that root's incident (G4). A device
   counted under an open incident stays with it while what explains it now is below that incident's root (the WAN is back, the core switch
   still down), so the recovery opens nothing new. A device alone (its siblings healthy) is judged on its own.
5. **Held while a parent is in doubt, for a bounded time** (review N-2). If no ancestor is DOWN but one is IN DOUBT (its reachability is
   failing but not yet confirmed, its last run could not complete, or it is STALE) the device is held as UNKNOWN (cause parent, "waiting
   for <parent>") for at most the **hold limit** (default 10 minutes; `CENTRAL_HOLD_LIMIT_SEC`, 120 to 3,600 s; `held_since` carries the
   start). The time it first failed is kept while it is held, so a flapping parent cannot restart its wait. After the limit it is judged
   on its own ("<parent> cannot be verified"); when many fail together the common-cause rule above already made them one incident. A
   device that already has an open incident of its own is not held (round 4).
   Bound (tested): a single
   device dead behind an uplink whose check cannot run alerts within hold limit + 3 failures + settle (about 17 minutes at the defaults);
   200 devices behind it make one incident.
6. **Attached to the root while it comes back** (review N-1, N-5, N-7). A device explained by a DOWN root is attached to that root
   (`attached_root`). When the root recovers (or is archived, or loses its check: N-5), the attached device that is not back yet stays
   UNKNOWN under the root's incident, is re-checked at once, and has a **recovery grace** (default 15 minutes; `CENTRAL_RECOVERY_GRACE_SEC`,
   60 to 3,600 s; `grace_until`): "not back yet after X recovered". After the grace it stays counted under the root's incident as "did not
   come back" (one grouped incident, not one per device); without an incident of the root it is judged on its own. A device that came back
   and fails later is a new, separate failure and alerts normally. Only a root that was confirmed DOWN attaches devices, so a parent whose
   check merely gives its first evidence holds nothing (N-7). Only a device with failing evidence of its own (NOT OK, or its last run
   failed) stays attached once the root recovered (round 4, R3-3).
7. **Root candidates and settle time** (review N-4). A candidate is NOT OK, not suppressed, held or attached, and still seen failing (its
   last result a failure: a NOT OK that is recovering opens nothing). If a parent could explain its problem, every ancestor's reachability
   must have a result taken after the device became a candidate (those checks are made due at once) and the candidate must have waited the
   settle time (the longest ancestor reachability interval, capped at 120 s, + one 15 s tick; `root_since`; when no ancestor has a
   reachability check: 3 minutes + one tick, round 5, R4-2), and it may wait longer for a forming group (G3, at most the hold limit). A
   device with no ancestor (or a check failure of its own) opens at once.
8. **One incident per root cause.** Each root has exactly one open incident (a unique index in the database too) with the number of devices
   it explains or that are still not back (and the cameras of NVRs among them). Incidents close only on POSITIVE evidence: the root OK again
   with nothing behind it still out (`recovered`; since round 5, G4, also: a root that devices depend on has not failed within the hold limit and no
   device behind it failed within 5 minutes, so a flapping or lossy root or link keeps one incident and an outage closes up to that long after it ends), the root now explained by a DOWN or unverifiable parent (`merged`), or the device no longer
   monitored (`removed`). A root that turns STALE or UNKNOWN keeps its incident open; a grouped incident (cause `common`) closes once every
   device behind it is back and its root has no failing evidence of its own (no check, a check that answers or cannot run: round 4, R3-5). An incident about a device's OWN check (recording,
   disk, ...) stays open while that check is NOT OK, even while the device's host is unreachable (review N-6), so a WAN cut does not close
   and re-open it.
9. **What the tests show** (`tests/unit/central-outage-sim.test.ts`, `tests/unit/central-outage-sim-r2.test.ts`: real engine, 15 s ticks,
   production jitter, seeded, 40 seeds unless noted). A 200-device location cut and restored at once, or restored with the devices coming
   back 0-120, 0-240 or 0-600 s after the uplink (power restore): exactly one incident ever, alerted once, closed as recovered. Each device
   losing and regaining its link at its own moment within 180 s: no alert at the recovery and at most two at the onset (the uplink, and a
   device whose link went more than the settle time before the uplink's). Five devices that stay down after a restore: no extra alert; one
   grouped incident on the uplink ("5 devices did not come back"). A separate failure after everything came back: alerts. Bounded holds
   (above), N-3, N-4, N-5, N-6, N-7 each with its own seeded test. The 5,000-device database test restores the uplink first and the 199
   devices behind it 30-90 s later, and asserts one incident ever (longer returns are covered by the seeded simulations only).
   Round 3 (`tests/unit/central-outage-sim-r3.test.ts`, the reviewer's round-2 scenarios, 40 seeds each): a device that does not come back
   after a window on its uplink alerts within the window end + grace + one minute (with and without dependants) and the incident carries
   `not_back_count` 1; everything back: never alerted, closed; an uplink failing 50 % of its runs with all 200 devices down (back at once or
   over 0..600 s), packet loss of 50 / 70 / 90 % on every check at the location, an uplink whose check errors (back at once or over 0..600
   s), WAN (errors) -> 4 switches -> 160 devices, and a switch with 20 devices that blips down for 4 minutes leaving 5 devices dead (one
   incident, on the switch): exactly one incident each; a device that fails again 120 / 300 / 600 s after a restore
   and one dead device behind an uplink flapping at 30 / 50 / 70 %: at most two incidents. In every one of these the devices still failing
   at the end (or, for packet loss, at the end of the loss) are reachable from an ALERTING open incident.
   Round 4 (`tests/unit/central-outage-sim-r4.test.ts`, the reviewer's round-3 scenarios, 40 seeds each; the round-1 to round-3 files still
   pass): WAN router -> ONE core switch -> 200 devices: a hard WAN cut (back at once or over 0..600 s) is exactly one incident, on the
   router, with no failing device uncovered from 5 minutes after the cut and `notify_seq` at most 3; the router's check flapping at 50 %
   with the core and devices down: at most 2 incidents (the second when the core opened before the router's first failure and was then
   merged), none uncovered from 5 minutes after the cut; packet loss of 50 / 70 % on every check: at most 2 incidents, at most 5 failing
   devices uncovered for a while during the loss. Independent failures: three of four switches failing 600 s apart are three incidents
   (nothing merged); a dead switch and two PCs switched off 20 minutes later are three; 3 of 6, 3 of 3, 3 of 7 devices dying 10 minutes
   apart are three (2 of 4: two); 3 of 5 PCs switched off together are one incident and a 4th failing 50 minutes later opens and alerts
   its own. A 30 / 60 / 90 s blip with an agent-silent PC (its own incident), a device whose check cannot run, or a device with no check:
   no new incident, the PC's incident untouched. A switch without a check whose 49 devices are down 30 minutes: one incident (cause
   `common`), covering them, closed once they are back. One outage-and-restore on a flat location of 200 (back at once, over 0..600 s,
   erroring or 50 % flapping uplink, packet loss 50 / 70 / 90 %): one incident, `notify_seq` 2 or 3, while `update_seq` moves 19 to 117
   times. The seeded topologies are flat locations (devices directly behind the uplink) and these nested shapes: WAN -> 4 switches, router
   -> 4 switches x 49, router -> 2 switches + PCs, uplink -> switch -> 3 switches, dual-homed devices, WAN -> one core switch. Not shown:
   other topologies and timings; packet loss below 50 % behind a core switch.
   Round 5 (`tests/unit/central-outage-sim-r5.test.ts`, re-review 4's scenarios R4-1..R4-5, 40 seeds unless noted; the round-1 to
   round-4 files still pass, with two bounds changed and stated there: one outage-and-restore may move `notify_seq` 4 times, open, common
   -> host, first "not back", close; and a dead device behind a flapping uplink keeps its own incident). The round-3/4 loss tests above
   lasted 30 minutes and their independent failures were 10 minutes apart; round 5 adds hours. Packet loss of 20 / 30 / 50 % on every
   check for 6 h at a 30-device location behind a checked router: one incident on the router (at 20 %, in 1 of 40 runs, also one device
   confirmed before the group formed), `notify_seq` at most 4; 30 % for 2 h on 200 devices (10 seeds): one; router -> core switch -> 200
   devices, 30 % for 2 h (10 seeds): at most 3, at most 2 open at once (verification runs, not in the unit gate: 6 h at 20 / 30 / 50 %
   on 200 devices, flat: one; behind the core switch: at most 6 / 4 / 2). A 2 h WAN cut with 30 devices at intervals 30..3,600 s behind
   an unchecked, erroring or checked router: one incident, no failing device uncovered for more than 45 s. 40 devices dying over 300 / 600
   s behind a switch that answers, is not checked or dies, and power fading over 300 / 600 s with the router last: one incident; over
   1,200 s: at most 2; the longest a failing device waited uncovered: 675 s (bound: hold limit + 3 minutes + 2 ticks). Two devices behind
   a router: one incident each when the router is unchecked (uncovered 195 s: the 3-minute settle) or erroring (600 s: the hold limit), one
   when it is checked. A flaky device (25 % for 4 h) then a WAN cut: one incident for the cut, the flaky device only its own. An
   agent-silent PC on a 30 / 50 % lossy link for 2 h: one incident, `notify_seq` at most 2. Three PCs switched off together and a 4th 15 /
   50 minutes later: the group's incident and the 4th's (a first PC's own incident, opened before the group formed, merged into it in some runs per
   case: 4 of 40). A switch dead 20 minutes before a WAN cut keeps its own incident, still open after the WAN is back. A device dying 60 / 180 /
   300 s after a restore: at most 2 incidents, covered. Two WAN cuts 20 minutes apart: two incidents. Not shown: other topologies and
   timings; loss behind a core switch can give up to 6 incidents in 6 h (the router's own confirmed-down spells and the core's group).

Cameras are not M-1 devices: the NVR -> camera correlation is Release 1 code, unchanged by M-1 (a camera whose NVR is down is "Recorder not
reachable", grouped under the NVR's outage). An NVR's incident here only carries the number of cameras mapped to it.

## 5. Maintenance windows

- Scope: a device (optionally with its dependants), a location, a cluster or a region ("group" of the brief: the existing hierarchy groups;
  camera groups are for cameras). Kind: one-off (at most 7 days) or weekly (weekdays, local start time, 1 to 1440 minutes, valid between
  two local dates at most 366 days apart). The IANA time zone is stored; weekly windows are computed in it (`mon_window_active`). Daylight
  saving: verified by migration 0062's self-check and an integration test with Europe/London across the March and October 2027 changes.
- Created and ended early by an administrator with admin.inventory at the scope (as the person), with a fresh sign-in; audited
  (`mon_window_created`, `mon_window_cancelled`). With "dependants" every dependant must also be within the caller's admin.inventory scope
  (review finding 6). At most 500 open windows per organisation. They expire by themselves (`expires_at`).
- Inside a window a device shows MAINTENANCE; its state is still evaluated and recorded. A root cause opening inside a window opens HELD
  (no alert). When the window is over (ended or ended early) the incident records `window_ended_at`, the root and its dependants are
  re-checked at once, and (review finding 3) it alerts (`alerted_at`, `released_at`) only on a FAILURE taken after the end; a repaired
  device passes and its incident closes with alert `none` (it never alerted). If no usable result at all (only "could not run") is taken
  within the hold limit after the end, it alerts too (review N-3). And (round 3, review P-1) once the window is over and devices behind a
  recovered root did not come back within their grace, it alerts: a held incident is released by a failure after the end, by no usable
  result within the hold limit, or by devices not back after the grace, and closes (never alerted) only when everything is back.

## 6. Availability

`lib/central/availability.ts` from `mon_periods`, `mon_eval_gaps` and the current evaluation silence:
availability = OK time / known time (OK + NOT OK); coverage = known time / (period - maintenance); unknown = UNKNOWN + STALE time, time in
an evaluation gap, and time no period covers (before monitoring started). Maintenance time is reported on its own. Unknown is never counted
as up. Review finding 7: time a device was unknown BECAUSE OF A PARENT is recorded as its own period state (`suppressed`) and shown in its
own column, so a location cut off from head office shows that time instead of a near-perfect availability; every switched-on device the
person can see counts (one without history is unknown for the whole period), under the location it is at now.

## 7. Proactive checks and the worker

- Own worker lease **`central`** (`lib/central/loop.ts`), separate from `monitor` and `fleet`; tick every 15 s; every database call is a
  fenced `mon_worker_*` function (`worker_fence`, SQLSTATE WL001 for a stale token). Prune hourly.
- One tick per organisation (`runCentralOrg`): snapshot -> due checks -> state machine -> correlation -> one fenced write (results, check
  states, changed devices, incident changes, then the re-checks). Bounded: 32 network checks in flight, 4 per location, at most 100 started
  per location and 3,000 per organisation per tick (oldest due first; the rest wait).
- The correlation policy (recovery grace, hold limit) is logged once at worker start (`central_policy`), with a warning
  (`central_policy_adjusted`) for every environment value that was clamped to its bounds or ignored (round 3, review P-4).
- Ceiling (review finding 9): 100 per location per tick at 4 ticks a minute is 400 check runs per location per minute; a location with more
  than about 400 checks at a 60 s interval cannot keep up and its states drift into STALE (honestly). Raise the interval or the cap for such
  a location. 3,000 per organisation per tick is 12,000 runs a minute.
- Real devices are contacted only for checks an administrator ENABLED (`mon_checks.enabled`, default off): the snapshot holds enabled checks
  only, and only their endpoints are run. The target guard (`lib/security/targets.ts`) is NOT what restricts this (review finding 4): its
  registrations are process-wide and the Release 1 monitor in the same process registers every enabled device; the guard still refuses
  anything never registered and every special address. The real probes are the existing monitor's (`lib/monitor/probes.ts`) and a TLS
  end-date reader (`lib/central/probes.ts`). Tests use fakes only.
- No credential is used by any check, and no outside text reaches a result: details are fixed phrases and numbers (`safeDetail`); the
  recording-health hook accepts a code and numbers only (unit test with a password in every probe answer).
- NVR recording health: `RecordingHealthProvider` / `RecordingHealthCode` (`recording`, `gaps`, `storage_error`, `not_recording`,
  `not_provided`). The default provider answers `not_provided` (UNKNOWN: "not provided yet (package C-1)"). C-1 implements the provider.

## 8. Budgets (asserted by `tests/integration/central-monitoring-perf.test.ts`)

5,000 devices over 200 locations (one location of 200), fake probes, production jitter (seeded), 15 s ticks, local stack on the build PC;
the run covers warm-up, a 200-device location outage and a staggered recovery (uplink first, then the devices 30-90 s later); the test organisation's monitoring rows are removed in bounded batches before its clean-up (`mon_purge_test`, review N-8):

| Measure | Budget | Measured (2026-11-20, fix round 1) |
|---|---|---|
| One evaluation tick (snapshot, checks, evaluation, fenced write), p95 | < 5 s | 689 ms and 2,809 ms (two runs of 34 ticks, fix round 2; the second while other suites had just run) |
| One evaluation tick, max | < 10 s | 744 ms / 2,810 ms |
| Dashboard query as a person (organisation-wide counts + first 200 rows; one location) | < 1 s | 30-35 ms p50, 32-37 ms max |
| The same with `effective_cache_size` 128 MB / 4 GB / 16 GB (`SET LOCAL`, round 5; PostgreSQL's default is 4 GB) | < 1 s | 20-22 ms each (2026-12-05, migration 0074) |
| The same with planner statistics taken before the organisation's 5,000 devices existed (right after a bulk import, before autovacuum analyses; rolled back), 128 MB / 4 GB | < 1 s | 22-27 ms (the first SECURITY DEFINER version, with a join for the root's name: 2.9-6 s, so the lookups were rewritten) |

Retention (`mon_worker_prune`): results 7 days and the newest 300 per check (pruned through each check's own index, review finding 10);
periods 90 days after they end; closed incidents 180 days; windows 90 days after they are over; evaluation gaps 90 days. Queries are capped:
dashboard page 500 rows, incidents 500 open / 200 closed, windows 1,000.

## 9. Permissions

- View: row-level security on every `mon_*` table by the IT view (`it.inventory.view` / `it.monitoring.view`) at the device or its
  location (`it_view_asset_ids`); windows by their scope (`mon_window_visible`). Camera rights give nothing. `mon_windows_list` is
  SECURITY INVOKER (row-level security decides). `mon_dashboard` is SECURITY DEFINER since round 5 (migration 0074, empty search_path,
  grant unchanged: authenticated), so its plan does not depend on the planner settings or on fresh statistics (section 8): each device's location and state, and a
  root's name, are primary-key lookups; it evaluates the person's visible
  devices (`it_view_asset_ids`) and locations (`any_grant_location_ids`) once and applies the same rules as the tables' policies
  (organisation = `current_org_id()`; `mon_eval` only for a person who sees at least one device; a root's name only for a visible device).
- Changes: `mon_check_save`, `mon_dependency_set`, `mon_window_create`, `mon_window_cancel` run as the person: administrative role, active,
  own password; `admin.inventory` at the scope (`has_capability_for_user`, MFA as the session has it; a scope the caller may not change is
  refused exactly like one that does not exist, review finding 12); a sign-in within the hour; audited.
  The Server Actions (`lib/actions/central.ts`) add the fresh sign-in guard `requireFreshMonitoring` and the administration rate limit.
- Service roles: `monitor_worker` gets only `mon_worker_orgs / _snapshot / _apply / _prune` (no table); `app_web` and `agent_service`
  get nothing new; `mon_age_test` (tests, test organisations only) the service key only. `privilege_violations()` pins all of it.

## 10. What A-1 builds on

`mon_incidents` (one row per root cause, `alert` = alerting / held / none, `alerted_at`, `released_at`, `held_window_id`, affected counts)
and `lib/central/queries.ts` (`listIncidents`, `getIncident`). A-1 adds acknowledgement, escalation, notification routing and reports; M-1
builds no notification routing. The machine-readable triggers (round 3, P-3; corrected in round 4, R3-4): **`notify_seq` is the A-1
notification trigger** (migration 0065): 1 when the incident opens alerting (0 when it opens held), + 1 when a held incident is released,
when `not_back_count` goes from 0 to more than 0 or the cause changes while it alerts, and when an incident that alerted closes; notify
when it moves. Round 5 (R4-3, R4-6): the engine records the cause so that it only gets worse (agent < common < host; `check` is its own
kind) and keeps `not_back_count` above 0 once it got there while the incident is open, so `notify_seq` moves on genuine escalations only:
open, release, the first "not back", a worse cause, close. **A `merged` close moves it too**: A-1 must read `close_reason` and
`merged_into` and must not announce "resolved" for a merge (the devices are now under the other incident, which has notified itself). `update_seq` (1 at opening, + 1 on every change of counts, title or cause, release, window end and close) is for "something
changed" (refresh a view), NOT for notifying: it moves with every device that returns. Incident `cause`: `host`, `agent`, `check`, or
`common` (devices behind the root failed together while the root is not confirmed down). `not_back_count` / `not_back_since` (devices behind the root whose recovery grace
ran out without them coming back, and when that count went above 0: the escalation of an outage that "recovered" but left devices dead).
No title needs to be parsed.

## 11. Verified locally vs not

Verified locally (fakes and synthetic data, test organisations only): the state machine, correlation, availability maths (unit); the
database end to end with fake probes, permissions as people (camera-only, another location, non-administrator, administrator without
admin.inventory, another organisation, stale sign-in), service-role refusals, fencing between two workers, maintenance hold, the
end-of-window re-check (alerts only on a failure after the end; a repaired device never alerts), early end, weekly zone arithmetic across
real daylight-saving changes, cycle refusal through uplinks, retention, evaluation gaps (integration); seeded jitter simulations of outages
at onset and recovery (unit); 5,000 devices with jitter, onset and recovery (performance). Not testable here: the dependants scope refusal
of a window (finding 6) never triggers while admin.inventory can only be granted for the whole organisation. The screens were type-checked, linted and built and their queries run as people in the tests.

NOT verified: real devices (no real NVR, PC, switch or AP was contacted; the real probes are the existing monitor's and a TLS reader), the
loop inside the running worker process (the owner's worker was not restarted), the screens in a browser, real agent telemetry beyond E-1's
simulator, and recording health (C-1).
