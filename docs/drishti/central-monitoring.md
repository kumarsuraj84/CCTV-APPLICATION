# Central IT monitoring (package M-1)

Release 2, package M-1. Tells an IT person the truth without crying wolf: per location and per device, OK / NOT OK / UNKNOWN / STALE /
MAINTENANCE, each with a reason and the time of its evidence, and outages correlated so one cause is one incident.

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
- The evidence time moves only with a result that agrees with the resulting state, so a state kept while the opposite results are counted
  ages and turns STALE if that lasts longer than the freshness window.
- Flapping is suppressed by the hysteresis (`open_after`, `close_after`: 1 to 10 each, per check).
- Scheduling: next run after the interval with a jitter of up to 10 % either way; back-off (x2, x4 at most) only once a NOT OK is confirmed
  or while the check cannot run, reset by a pass (the failures that open a NOT OK are counted at the normal pace).

Bounds (code and database): interval 30 s to 24 h; timeout 0.5 to 30 s and shorter than the interval; freshness 60 s to 7 days and at
least the interval; parameters only those of the kind, integers within their bounds (`PARAM_BOUNDS`).

## 4. Correlation rules (`lib/central/correlate.ts`)

1. **Topology.** Parents = explicit network dependencies; a device without one depends on its location's uplink (not the uplink itself).
   Edges that would close a cycle are refused: explicit ones by the database (`asset_dependencies_no_cycle`, and `mon_dependency_set`
   follows uplinks too), implicit ones by the engine (dropped and logged as `central_topology_issues`). Order never matters (ids sorted).
2. **Down.** A device is DOWN when its own state is NOT OK with cause host. A parent whose only problem is a full disk or a silent agent
   explains nothing about its children.
3. **Suppressed by parent.** A device that is not OK by its own evidence and has a DOWN ancestor (any level, any parent: a shared or a
   second parent counts) is UNKNOWN with cause parent, `suppressed_by` = the root (the topmost DOWN device of that chain), `suppressed_via`
   = the nearest DOWN parent. A device whose own checks pass stays OK under a down parent (its evidence says it answers).
4. **One incident per root cause.** Roots are the devices left NOT OK and not suppressed. Each has exactly one open incident (a unique index
   in the database too) with the number of devices it explains (and the cameras of NVRs among them). When a parent fails after its child,
   the child's incident closes as `merged` into the parent's. A recovered root closes `recovered`; a device that is no longer monitored
   closes `removed`.
5. **Location-wide outage.** All devices of a location behind its uplink failing = one incident (the uplink) and the rest UNKNOWN (parent):
   unit test with 200 devices, and the 5,000-device performance test with a 200-device location.

Release 1's camera correlation (a camera whose NVR is down is "Recorder not reachable", grouped under the NVR's outage) is unchanged; the
NVR's incident here carries the number of cameras mapped to it.

## 5. Maintenance windows

- Scope: a device (optionally with its dependants), a location, a cluster or a region ("group" of the brief: the existing hierarchy groups;
  camera groups are for cameras). Kind: one-off (at most 7 days) or weekly (weekdays, local start time, 1 to 1440 minutes, valid between
  two local dates at most 366 days apart). The IANA time zone is stored; weekly windows are computed in it (`mon_window_active`,
  daylight saving included; self-checked by the migration).
- Created and ended early by an administrator with admin.inventory at the scope (as the person), with a fresh sign-in; audited
  (`mon_window_created`, `mon_window_cancelled`). At most 500 open windows per organisation. They expire by themselves (`expires_at`).
- Inside a window a device shows MAINTENANCE; its state is still evaluated and recorded. A root cause opening inside a window opens HELD
  (no alert). When the root is no longer inside a window (it ended or was ended early) it is re-evaluated at the next tick: still NOT OK ->
  `alerting` (`alerted_at`, `released_at`); recovered meanwhile -> closed with alert `none` (it never alerted).

## 6. Availability

`lib/central/availability.ts` from `mon_periods`, `mon_eval_gaps` and the current evaluation silence:
availability = OK time / known time (OK + NOT OK); coverage = known time / (period - maintenance); unknown = UNKNOWN + STALE time, time in
an evaluation gap, and time no period covers (before monitoring started). Maintenance time is reported on its own. Unknown is never counted
as up; the screen shows availability, coverage and unknown side by side, per location and for everything the person can see.

## 7. Proactive checks and the worker

- Own worker lease **`central`** (`lib/central/loop.ts`), separate from `monitor` and `fleet`; tick every 15 s; every database call is a
  fenced `mon_worker_*` function (`worker_fence`, SQLSTATE WL001 for a stale token). Prune hourly.
- One tick per organisation (`runCentralOrg`): snapshot -> due checks -> state machine -> correlation -> one fenced write. Bounded:
  32 network checks in flight, 4 per location, at most 100 started per location and 3,000 per organisation per tick (oldest due first;
  the rest wait).
- Real devices are contacted only for checks an administrator ENABLED (`mon_checks.enabled`, default off): the tick registers only those
  endpoints with the target guard (`lib/security/targets.ts`), which refuses anything else. The real probes are the existing monitor's
  (`lib/monitor/probes.ts`) and a TLS end-date reader (`lib/central/probes.ts`). Tests use fakes only.
- No credential is used by any check, and no outside text reaches a result: details are fixed phrases and numbers (`safeDetail`); the
  recording-health hook accepts a code and numbers only (unit test with a password in every probe answer).
- NVR recording health: `RecordingHealthProvider` / `RecordingHealthCode` (`recording`, `gaps`, `storage_error`, `not_recording`,
  `not_provided`). The default provider answers `not_provided` (UNKNOWN: "not provided yet (package C-1)"). C-1 implements the provider.

## 8. Budgets (asserted by `tests/integration/central-monitoring-perf.test.ts`)

5,000 devices over 200 locations (one location of 200), fake probes, local stack on the build PC:

| Measure | Budget | Measured (2026-11-20) |
|---|---|---|
| One evaluation tick (snapshot, checks, evaluation, fenced write), p95 | < 5 s | 553 ms (first run), 937 ms (regression run) |
| One evaluation tick, max | < 10 s | 553 ms / 937 ms |
| Dashboard query as a person (organisation-wide counts + first 200 rows; one location) | < 1 s | 35-36 ms p50, 38-39 ms max |

Retention (`mon_worker_prune`): results 7 days and the newest 300 per check; periods 90 days after they end; closed incidents 180 days;
windows 90 days after they are over; evaluation gaps 90 days. Queries are capped: dashboard page 500 rows, incidents 500 open / 200 closed,
windows 1,000.

## 9. Permissions

- View: row-level security on every `mon_*` table by the IT view (`it.inventory.view` / `it.monitoring.view`) at the device or its
  location (`it_view_asset_ids`); windows by their scope (`mon_window_visible`). Camera rights give nothing. `mon_dashboard` and
  `mon_windows_list` are SECURITY INVOKER (row-level security decides).
- Changes: `mon_check_save`, `mon_dependency_set`, `mon_window_create`, `mon_window_cancel` run as the person: administrative role, active,
  own password; `admin.inventory` at the scope (`has_capability_for_user`, MFA as the session has it); a sign-in within the hour; audited.
  The Server Actions (`lib/actions/central.ts`) add the fresh sign-in guard `requireFreshMonitoring` and the administration rate limit.
- Service roles: `monitor_worker` gets only `mon_worker_orgs / _snapshot / _apply / _prune` (no table); `app_web` and `agent_service`
  get nothing new; `mon_age_test` (tests, test organisations only) the service key only. `privilege_violations()` pins all of it.

## 10. What A-1 builds on

`mon_incidents` (one row per root cause, `alert` = alerting / held / none, `alerted_at`, `released_at`, `held_window_id`, affected counts)
and `lib/central/queries.ts` (`listIncidents`, `getIncident`). A-1 adds acknowledgement, escalation, notification routing and reports; M-1
builds no notification routing.

## 11. Verified locally vs not

Verified locally (fakes and synthetic data, test organisations only): the state machine, correlation, availability maths (unit); the
database end to end with fake probes, permissions as people (camera-only, another location, non-administrator, administrator without
admin.inventory, another organisation, stale sign-in), service-role refusals, fencing between two workers, maintenance hold and the
end-of-window re-evaluation, early end, weekly zone arithmetic, cycle refusal through uplinks, retention, evaluation gaps (integration);
5,000 devices (performance). The screens were type-checked, linted and built and their queries run as people in the tests.

NOT verified: real devices (no real NVR, PC, switch or AP was contacted; the real probes are the existing monitor's and a TLS reader), the
loop inside the running worker process (the owner's worker was not restarted), the screens in a browser, real agent telemetry beyond E-1's
simulator, and recording health (C-1).
