# Wallpaper and screensaver for every Windows user (package W-1)

Release 2, priority workflow. Builds on E-1 (`docs/drishti/agent-enrolment.md`: device identity, check-in, the SYSTEM agent).
Migration `supabase/migrations/20261021000055_w1_branding.sql` (rollback `supabase/rollback/20261021000055_w1_branding_rollback.sql`).
Tracker rows I-1..I-11 (`docs/drishti/RELEASE-2-TRACKER.md`).

**The requirement.** IT uploads approved branding content, chooses computers or locations, and it reaches every relevant Windows user of
those computers, now and in the future, without anybody knowing their user names or passwords. Installation needs the machine
administrator's authority once (the agent service of E-1). No user password is ever collected, reset or used for an automatic sign-in.

**Honest status.** The server side, the screens, the protocol and the Windows-side *rules* are built and tested locally (database,
routes, simulator with many accounts and sessions, PowerShell pure functions). **Nothing of the Windows side has run on a real PC**:
staging, the helper, the logon registration, the session starter, the read-back, the Photos screensaver route and the uninstall are
UNVERIFIED until the lab procedure at the end of this file is run and recorded.

## 1. How it works

```
 administrator (fresh sign-in)                       database (0055)                        the PC (agent of E-1, SYSTEM)                 each user's session
 ─ upload picture ──────────────► branding_asset_create ── assets + blobs (SHA-256)
 ─ publish policy version ──────► branding_policy_publish ─ policy @ scope, immutable version
                                                              │
   check-in (regular 300 s; after it received a version, ◄───┤
   every delivery_target_sec until settled there)            │ agent_branding_desired: resolve, record delivery
   answer: { branding: desired state }  ─────────────────────────────────────────► stage: download each image once
                                                              │                        (POST /api/agent/asset, own images only),
                                         agent_branding_asset ┘                        verify SHA-256, assets\<sha>.<ext>,
                                                                                       branding\policy.json written last
                                                                                       start task \Drishti\DrishtiUserHelper ──► helper (no admin rights):
                                                                                                                                  SID + session id, policy.json,
                                                                                                                                  GPO/MDM check, apply via SPI +
                                                                                                                                  own HKCU, READ BACK, result file
                                                                                       results\<sid>_<session>_<id>.json ◄──────── (create-only folder)
   next check-in: branding_report (per SID / session) ──► agent_branding_report: states, verification re-checked, delivery times
```

A policy version is **desired state, not a command** (the job-engine rule of `docs/drishti/job-engine.md`): the PC converges on the
latest version whenever it can; nothing is queued. An offline PC that returns gets only the version that wins *now*.

## 2. Policies, versions, precedence

- A **policy** applies at exactly one scope: the whole organisation, a region, a cluster, a location, or one computer (endpoint). One
  active policy per scope (a unique index), so two policies can never tie. Its scope never changes (withdraw it and make another).
- A **version** is immutable once published (trigger `branding_immutable`, DR055, also against the database owner; no API role has any
  write right). A change is a new version; the policy points at its current one.
- **Resolution** (`branding_resolve_set`, one SQL query for one or all endpoints): explicit endpoint > location > cluster > region >
  organisation, the most specific active policy with a published version wins. A policy on an **archived** location, cluster or region
  does not apply; the walk continues to that node's parents. Archiving a location (the audited `inventory_archive`) archives its
  assets, so its enrolled PCs stop authenticating and get nothing at all; no policy can be published on an archived scope.
- **Withdraw** a policy: from the next check-in the next less specific policy wins (or none). **Nothing is reverted on the PCs**:
  Drishti never touches what it does not own, and it does not know what each user had before.
- **Supersession**: a newer version replaces the staged files of the older one; a report about an older version (an outbox replay) is
  ignored; the PC downloads only images of its current version (`agent_branding_asset` serves nothing else).

## 3. Pictures (assets)

Upload on `/admin/branding` (an administrative role with admin.inventory, fresh sign-in). Checked on the server (`lib/branding/image.ts`,
no image library):

| Rule | Detail |
|---|---|
| Formats | PNG, JPEG (baseline / progressive), BMP (uncompressed or bit-fields), recognised by content; the name's extension must agree |
| Refused | GIF, WebP, SVG, TIFF, HEIC, programs, archives; **a `.scr` is an executable package: never uploadable in this release** (the signing authority comes with F-1); an uploaded JPG is never treated as a screensaver |
| Size | at most 10 MB; 320 x 240 to 16384 x 16384 pixels, at most 40 megapixels |
| Real dimensions | read from the header AND checked against the data: a PNG's picture data is inflated (streamed, counted) and must be exactly the size its header promises; a JPEG needs one frame and its end marker; a BMP's pixel array must fit exactly |
| Animated | APNG refused |
| Polyglots | refused: any byte after the picture's end (a ZIP, a second picture), known web-page, script or PDF markers anywhere, a BMP gap between header and pixels. Pixel data itself can carry any bytes; the protection that holds is that pictures are served only as `image/*` with `nosniff` + `sandbox` (people) or as octet-stream (agents) (fix round 1, M-1) |
| Decodable | JPEG SOF0/1/2 only (lossless, hierarchical, arithmetic refused: Windows does not show them); a palette PNG needs its palette (M-2) |
| Metadata | removed, never kept: PNG text / EXIF / time / ICC chunks; JPEG APP1 (EXIF, XMP), APP2 (ICC, MPF), APP13 (IPTC), comments, JFIF; what was removed is recorded and shown |
| Hash | SHA-256 of the cleaned bytes; the database recomputes it from the bytes it stores and refuses a mismatch |
| Versions | "new version of" an image keeps its family; the same bytes uploaded twice are stored once (an archived one is named as archived, M-3) |
| Storage | `branding_assets` (metadata) + `branding_asset_blobs` (bytea): read only by the database and the service key |
| Preview | `GET /api/branding/assets/<id>`: a signed-in person who finished signing in; the database decides as the person (row-level security: their organisation, IT view or admin.inventory); never public, `Content-Security-Policy: sandbox` |
| To the PCs | only `POST /api/agent/asset` with the device credential, only a hash of the PC's own resolved version; the bytes are checked against the hash before they are sent and again on the PC |
| Archive | an image used by an active policy's current version cannot be archived |

Display styles: fill, fit, stretch, tile, centre, span (`HKCU\Control Panel\Desktop` `WallpaperStyle` / `TileWallpaper`: 10/0, 6/0,
2/0, 0/1, 0/0, 22/0).

## 4. On the PC

### 4.1 The SYSTEM agent (staging; it never writes a registry value)

Each check-in answer carries `branding` (the desired state; `null`: no policy applies; absent: it could not be read just now, the PC
keeps its cache). The agent (`Drishti-Agent.ps1` with `Drishti.Agent.Branding.ps1`):

1. checks the desired state (`Test-DrishtiDesired`: every hash must be 64 hex characters and every format png/jpg/bmp, because they
   become file names; only allow-listed screensavers; bounded numbers);
2. downloads each image it does not have yet (by SHA-256) to `assets\<sha>.<ext>.part`, refuses anything over 10 MB or with another
   SHA-256, then moves it into place; removes staged images the version does not need; refreshes `assets\slideshow\` (exactly the
   slideshow images, for the Photos screensaver);
3. writes `branding\policy.json` (version, mode, hashes, styles, settings, staged paths) LAST, so a helper only ever sees a complete
   version, and keeps working offline from it;
4. starts the helpers in the open sessions (below) at once for a newly staged version, then every 15 minutes in enforced mode and every
   hour in default mode (`Get-DrishtiHelperDue`);
5. before each check-in, reads the helpers' result files and the open sessions and puts a `branding_report` into the check-in (it
   travels through the journaled outbox like everything else).

Folders under `C:\ProgramData\Drishti\Agent` (owner Administrators, inheritance off, set by SID):

| Folder | SYSTEM, Administrators | Users | Why |
|---|---|---|---|
| `assets\`, `assets\slideshow\`, `branding\` | full control | read and execute | each user's helper reads the policy and the images; nobody else can change them |
| `results\` | full control | **create files only** (no list, no read, no delete) + CREATOR OWNER on the files each one made | a user writes their own result; nobody sees or changes another's; the agent believes a file only when its owner is the SID it names (`Test-DrishtiResultFacts`) |

The rest of the data folder stays SYSTEM and Administrators only (E-1). Users can open a file in `assets\` by its full path although
they cannot list the parent folder: Windows grants "bypass traverse checking" to everyone by default (UNVERIFIED on the lab image).

### 4.2 The per-user helper (in the user's own session, no administrator rights)

`Drishti-UserHelper.ps1`:

- identifies the user by **SID** (`WindowsIdentity.GetCurrent().User`) and the session by its **id**; never by an account name. It exits
  when it runs as SYSTEM or a service SID, and reports `failed` (without doing anything) for a full administrator token (UAC off);
- leaves a **locked** session (the lock screen `LogonUI` runs in it) or a **disconnected** one (`query user` state `Disc`) alone:
  `waiting_for_login`, served at the next unlock or sign-in;
- reads the Group Policy / MDM values that own these settings; a setting they own is never written: `policy_conflict` (list in 4.4);
- decides (`Get-DrishtiApplyDecision`, the same rules as `lib/branding/apply.ts`):
  - **default** mode: applied once per user and version; if the user changes it later it is reported as drift and never re-applied;
  - **enforced** mode: re-applied when the read-back differs, with a back-off (300 s x 2^(tries-1)), and after 5 tries it stops and
    reports `policy_conflict` ("something else keeps changing this setting"): no endless fight;
  - a default-mode write that never verifies is retried the same bounded way, then `failed`;
- applies through the supported interface: `SystemParametersInfo` `SPI_SETDESKWALLPAPER` and `SPI_SETSCREENSAVETIMEOUT / ACTIVE /
  SECURE` with `SPIF_UPDATEINIFILE | SPIF_SENDCHANGE` (the desktop refreshes at once: no reboot, no logoff, no Explorer restart), and
  only the user's own `HKCU\Control Panel\Desktop` values `WallpaperStyle`, `TileWallpaper`, `SCRNSAVE.EXE`. Nothing else is touched;
- **reads back in the same session**: `SPI_GETDESKWALLPAPER` (when Windows answers with its transcoded copy, the registry value names
  the source), the style values, `SPI_GETSCREENSAVE*` and `SCRNSAVE.EXE`; writes one result file (`CreateNew`) into `results\`;
- remembers its tries per version in `%LOCALAPPDATA%\Drishti\branding-state.json` (the user's own profile).

The Windows functions are declared in memory with `System.Reflection.Emit` (`DefinePInvokeMethod`): nothing is compiled (no
`Add-Type`, no csc.exe), no file is written for it. In **Constrained Language Mode** (AppLocker or WDAC script rules) this is not
allowed: the helper reports `failed` with that reason. UNVERIFIED: whether endpoint antivirus (AMSI) flags the in-memory declaration.

Never: SYSTEM's own HKCU as a stand-in, `HKEY_USERS\.DEFAULT` as a template, loading or editing other users' hives (`reg load`,
`NTUSER.DAT`), a forced logoff, an Explorer restart, unlocking anything, starting the screensaver (static rules in
`tests/unit/branding-ps.test.ts` fail if any of these appears).

### 4.3 Who starts the helper

| Who | How | Why this and not something else |
|---|---|---|
| Future, new and signed-out users | the scheduled task `\Drishti\DrishtiUserHelper`, registered by the installer: principal **the local Users group** (by SID S-1-5-32-545, its name looked up in the PC's language), **limited** rights, triggers **at any sign-in** and on **session unlock, console connect, remote connect** | The machine Run key starts only at Explorer start-up (no unlock, no reconnect, no start on demand) and runs its command line in every session for ever; the task runs one known script with limited rights, can be started on demand, and the uninstaller removes it with one command. No user password is stored: a group principal runs in each member's own interactive session with that session's token. |
| Users already signed in (console and RDP) | the SYSTEM agent starts the same task on demand (`Start-ScheduledTask`); Task Scheduler runs one instance in each signed-in member's session with that session's own token (`MultipleInstances Parallel`) | **Deviation from the brief's "WTS session token" route**: obtaining a session's token (`WTSQueryUserToken`) and `CreateProcessAsUser` need native code (a compiled service host or large in-memory interop). The Task Scheduler is the built-in Windows service doing exactly that, with no code of ours holding a user token. The agent still enumerates the sessions for the report (each `explorer.exe`'s session id and owner SID through CIM, the state from `query user`; no name is read). UNVERIFIED: that an on-demand start of a group task reaches every signed-in member's session (lab item). |
| Locked / disconnected sessions | not touched; the unlock / reconnect trigger starts the helper | as required |

### 4.4 Group Policy / MDM conflicts (reported, never fought)

The helper reads (never writes) these values; one present for a setting the version sets is a `policy_conflict` and that setting is not
written (`lib/branding/apply.ts` `POLICY_VALUES`, the same list in PowerShell):

- wallpaper: `HKCU\...\Policies\System\Wallpaper`, `WallpaperStyle`; `HKLM\...\Policies\System\Wallpaper`;
  `...\Policies\ActiveDesktop\NoChangingWallPaper` (HKCU and HKLM); MDM `HKLM\...\PersonalizationCSP\DesktopImagePath`, `DesktopImageUrl`;
- screensaver: `HKCU` and `HKLM` `\Software\Policies\Microsoft\Windows\Control Panel\Desktop\` `ScreenSaveActive`, `ScreenSaveTimeOut`,
  `ScreenSaverIsSecure`, `SCRNSAVE.EXE`.

UNVERIFIED on a domain PC (tracker I-10: a domain lab).

### 4.5 Screensaver

Only an installed, **allow-listed** Windows screensaver from `System32`: blank (`scrnsave.scr`), Bubbles, Mystify, Ribbons, and the
**Photos slideshow** (`PhotoScreensaver.scr`) pointed at `assets\slideshow\` (the branded images of the version). Settings: enabled,
idle time (1 to 120 minutes), "on resume, display logon screen". Changing the settings never starts the screensaver: Windows starts it
after the idle time. The Photos route sets `HKCU\Software\Microsoft\Windows Photo Viewer\Slideshow\Screensaver\EncryptedPIDL` (the
folder's shell item list protected with the user's DPAPI key): this value format is Windows' own and undocumented, so the Photos route
is **UNVERIFIED** until a lab run proves it (if it does not, the Photos option is removed and the branded route waits for a signed
`.scr` in F-1). A custom `.scr` is an executable package: not uploadable, not selectable, in this release (the UI and the database say so).

## 5. States

Per endpoint and per user SID (with its last session id), exactly these, with the time and the reason:

| State | Meaning |
|---|---|
| `waiting_for_device` | The computer has not fetched the version that wins now (switched off, offline, not checked in yet). Computed, never stored. |
| `downloading` | It received the desired state and is fetching the images. |
| `staged` | The images are on the computer (SHA-256 checked); no session has applied them yet. |
| `applied_awaiting_verification` | Written in the user's session; the read-back did not (yet) match. |
| `configuration_verified` | **Only** the in-session read-back matching the version's values. |
| `waiting_for_login` | Nobody signed in, or the session is locked or disconnected. |
| `policy_conflict` | A GPO / MDM value owns the setting, or something else kept changing it (enforced mode stopped). |
| `failed` | It could not stage or apply (with the reason). |

The server never takes the PC's word for "verified": `agent_branding_report` re-checks the reported read-back against the version
(the wallpaper file's hash taken from the read-back path, the style, the screensaver kind, idle time, secure flag, enabled) and stores
`applied_awaiting_verification` with the reason when it does not match. A write or an exit code alone never reaches
`configuration_verified`. Default-mode drift keeps the verified read-back and sets `drift`.

The endpoint's own state is derived: failed (staging) > downloading > policy_conflict > failed (an account) > applied_awaiting_verification
> staged > configuration_verified (at least one account) > waiting_for_login.

**No screenshots.** Drishti never captures anybody's desktop. Visual proof is the **supervised visual pilot** (section 9).

## 6. Delivery target and measurement

`branding_settings.delivery_target_sec` (default 60, 60 to 3600; set on `/admin/branding`). While a PC's state for its current version is
not settled (downloading, staged, applied_awaiting_verification; at most a day), the check-in answer lowers its interval to the target.
The measurement (`branding_deliveries`, per endpoint and version): when the version became desired for it (its publication, or a later
withdrawal that made it win), whether the PC was online then (a check-in in the 15 minutes before), the first check-in that received it,
the staged time, the first verified time. The screens show p50 / p95 of each, for PCs that were online, against the target.

**Not promised:** the *first* receipt is bounded by the PC's regular interval (E-1: 300 s), because a PC learns of a new version only
when it checks in. With the default interval the measured "received" p95 will be up to about 5 minutes; reaching 60 s needs the regular
interval at 60 s (`endpoints.next_checkin_sec`; ~4 small requests a minute per PC). Local measurement (`tests/integration/branding-perf.test.ts`,
500 simulated PCs, 25 at a time, local database): a check-in with the desired state p50 33 ms / p95 40 ms; 500 downloads and reports in
about 2 s; the status board of 500 PCs in 32 ms.

## 7. Permissions

| What | Who |
|---|---|
| View the page, the states, the board | `it.inventory.view` or `it.monitoring.view`; the per-computer and per-account states only for the computers of the person's IT view, decided by the database as the person (`branding_status_endpoints / _sessions`, row-level security on the state tables) |
| Upload, archive, publish, withdraw, the target, the preview | an administrative role AND `admin.inventory` covering the policy's scope (`branding_check_admin`; admin.inventory is organisation-wide only today), a **fresh sign-in** for every change (`lib/auth/fresh.ts`), the administration rate limit; every change audited in `admin_audit_log` with actor, scope, version and picture hash (`branding_asset_uploaded`, `branding_asset_archived`, `branding_policy_published`, `branding_policy_withdrawn`, `branding_settings_changed`) |
| The PC | its own desired state, the images of its own resolved version, its own results (`agent_service`: `agent_branding_desired`, `agent_branding_asset`, `agent_branding_report`); no agent path writes a policy, a version or an image |
| Camera rights | never give any of this |

## 8. Limits

Image 10 MB; slideshow 1 to 10 images; report 64 sessions and 64 KB; a read-back 4 KB; reasons 500 characters; 200 accounts kept per
endpoint; 20 delivery rows per endpoint; image downloads 60 an hour per PC; every agent request of one address 6,000 an hour (was
3,000: rollout check-ins every 60 s); the branding page's upload 11 MB (the global Next.js limits are 11 MB now; every other page keeps
its own smaller limit in `lib/web/body-limit.ts`); 2,000 rows in the effective preview.

## 9. Supervised visual pilot (instead of screenshots)

On one pilot PC, with its user present:

1. Publish the policy for that one computer first (scope: one computer).
2. With the user signed in, wait for "Verified in the session" on the policy page (the account shows by SID).
3. Look together: the picture and its display style on every monitor, no flicker, no Explorer restart, the user's open work undisturbed.
4. Lock and unlock; sign out and in; sign in as a second, new user: each shows the picture; nobody typed a password for Drishti.
5. With a screensaver: wait the idle time; it starts then (never at once when the policy arrives) and asks for the sign-in on resume when set.
6. Record the result, the computer and the time in the pilot record. Only then widen the scope to its location.

## 10. What is verified locally, and what is UNVERIFIED

Verified locally (this development PC, local database):
- migration 0055 applied, its self-check, `privilege_violations()` empty, rollback run for real and re-applied, dry run clean;
  the immutability trigger fires for the database owner (checked with psql);
- precedence, ties, withdrawal, archived scope, supersession, offline return (latest only), the asset isolation, the read-back
  re-check, conflicts, default vs enforced, the people's permissions (database and action level), uploads, audit, delivery measurement,
  500-PC performance (`tests/integration/branding-db.test.ts`, `branding-perf.test.ts`);
- the image checks (`tests/unit/branding-image.test.ts`), the route logic (`branding-service.test.ts`);
- the PowerShell: static rules, the parser, and the pure functions against the same cases as the TypeScript rules
  (`tests/unit/branding-ps.test.ts`, `agent-ps.test.ts`).

UNVERIFIED (needs the Windows lab, then a supervised pilot PC):
- staging as SYSTEM, the folder ACLs (results create-only; Users reading `assets\` through a parent they cannot list);
- the helper: `SystemParametersInfo` through `Reflection.Emit`, the read-back values (including Windows' transcoded wallpaper path),
  the lock / disconnect detection, AMSI's view of the in-memory declaration, Constrained Language Mode;
- the logon registration (group principal, session-state triggers) and the on-demand start reaching every signed-in session (console
  and RDP), Windows 10 and 11, workgroup and domain;
- the console window flash of a hidden PowerShell started by the task (`-WindowStyle Hidden` may show a console for a moment);
- the Photos screensaver route (`EncryptedPIDL`); GPO / MDM detection on a domain PC; uninstall.

## 11. Lab validation (manual; then record the results here)

`tests/windows-lab/branding.lab.test.ts` (opt-in, `DRISHTI_WINDOWS_LAB=1 npm run test:windows-lab`; the helper part also needs
`DRISHTI_WINDOWS_LAB_HELPER=1` and changes that account's wallpaper) automates the folder rights and one helper run. The multi-user runs
need people at the PC (they are `it.todo` items in that file):

1. A lab PC (Windows 11 Pro and one Windows 10), two local test accounts, one domain or Entra account; install the agent (E-1 procedure).
2. Publish a one-computer policy (default mode, fill). Console user and an RDP user signed in: both verified within the target, nothing
   restarted, work undisturbed.
3. Lock the console: `waiting_for_login`; unlock: verified within a minute. Disconnect the RDP session: `waiting_for_login`; reconnect.
4. Create a new local account and sign in for the first time: verified at that sign-in.
5. Set a GPO "Desktop Wallpaper": `policy_conflict`; the GPO picture stays; no repeated writes in the logs.
6. Enforced mode, the user changes the wallpaper each time: re-applied with back-off, then `policy_conflict` after 5 tries.
7. Screensaver: blank, then Photos slideshow; starts only after the idle time; resume asks for sign-in when set.
8. Constrained Language Mode on (AppLocker script rules): the helper reports `failed` with the reason.
9. Uninstall: both tasks gone, `assets\`, `branding\`, `results\` gone; the users keep their current wallpaper.

## 12. Uninstall

`Uninstall-DrishtiAgent.ps1` removes both scheduled tasks (`\Drishti\DrishtiAgent` and `\Drishti\DrishtiUserHelper`, the logon
registration) and the whole data folder (staged images, policy cache, results). The users' current wallpaper and screensaver settings
are left as they are, and each user's small `%LOCALAPPDATA%\Drishti\branding-state.json` stays in their own profile: the uninstaller
opens no other user's profile or hive. Windows usually keeps showing a removed wallpaper from its own transcoded copy until the user
changes it.

## 13. Troubleshooting (`logs\agent.log`)

| Line | Meaning |
|---|---|
| `branding: staged image <hash>` | an image arrived and matched its SHA-256 |
| `branding: not staged: An image could not be downloaded (status N) ...` | tried again at the next check-in; 404 means the version changed meanwhile |
| `branding: not staged: A downloaded image did not match its SHA-256 ...` | discarded; check what is between the PC and the server |
| `branding: a result file ... : ignored` | a file in `results\` whose owner, name or content did not agree (someone wrote one for another account) |
| `branding: no policy applies any more (nothing is reverted)` | the policy was withdrawn |

## 14. Review fix round 1 (`.superpowers/sdd/drishti2/w1-review.md`)

- **Reports never block a PC (C-1).** A result file is written by a user, so nothing in it is trusted. The SYSTEM agent rebuilds every
  report entry from known keys and checks it against the server's schema (`ConvertTo-DrishtiSessionItem`); an entry that fails is left
  out AND forgotten (never re-sent). The server no longer validates the report inside the strict check-in envelope: it checks it entry by
  entry (`sanitiseBrandingReport`), drops a bad entry (logged with the count), ignores a report whose envelope is wrong, and ALWAYS
  accepts the check-in. Fix round 2 (re-review N-1, M-R2): the agent declares branding in the `X-Drishti-Features` request header,
  never in the body, so an older (E-1) server's strict schema still takes its check-ins; and a check-in refused with 400 while it carried
  a report is sent ONCE more without the report: if that is accepted (a server rolled back to E-1, which does not know the field), the
  remembered results are forgotten and reports pause for a day while telemetry goes on; if it is refused again, the 400 was about
  something else and reports are not paused. `tests/unit/branding-ps.test.ts` parses the agent's bodies with the E-1 schema.
- **Drift is not "verified" (I-1).** Default mode reports a later change by the user as `applied_awaiting_verification` with `drift`,
  the CURRENT read-back and the reason "changed by the user since it was verified; default mode does not re-apply it". It is never
  counted as verified; nothing stored is ever sent again as evidence.
- **Enforcement does not wear out (I-2).** The try count is CONSECUTIVE tries that did not verify (a verified read-back resets it); the
  hard stop (`policy_conflict`) comes after 5 such tries, or after 5 applies within 24 hours even when each verified (something resets it
  again and again).
- **Measurement (I-3).** `effective_at` is the version's publication, or the later withdrawal of a MORE SPECIFIC policy that covered
  this computer (migration `20261021000056`); a withdrawal elsewhere no longer shifts it. The screens say plainly that the first receipt
  is bounded by the computers' regular check-in interval (shown) and give the measured p95; the delivery target is the interval only
  AFTER a computer received a version, until it is settled there.
- **No names in read-backs (I-4).** A wallpaper path leaves the session only as `<sha256>.<ext>` (a staged file) or `other`; the agent,
  the route and the database each reduce it again.
- **Ageing and old agents (I-5).** An account that is not signed in and whose last result is over 12 hours old is reported as
  `waiting_for_login`. Only an agent that declares the `branding` feature in its check-in gets the desired state and the hint: an E-1 agent
  (0.2.0) gets neither and gets no branding state row.
- **Smaller items.** Image downloads: at most 4 served at the same time per web process (a 10 MB picture costs about 50 MB of transient
  memory: measured locally, 100 downloads of a 9.2 MB picture 25 at a time, p95 2.5 s, +400 MB RSS at peak; with the cap of 4, more wait
  for a later check-in) (M-6); the download count is taken only after the device authenticated (M-7); the document is fitted to what the
  report leaves of the send limit (M-8); a helper task that is missing or cannot start is logged and shown as the endpoint's reason (M-9);
  results are read by name pattern with at most 5 files per account, junk removed unread (M-10); a try is remembered before the write, so
  an always-failing write reaches the hard stop (M-11); a withdrawal audit carries the slideshow hashes, and with no policy left the staged
  images are removed too (M-12).
- **Upgrade from an E-1 install (M-9).** There is no self-update: an E-1 PC is revoked on the Endpoints page, uninstalled and installed
  again with a new token (the installer refuses an existing install). Until then it keeps checking in as before and gets no branding.
- **Threat note (M-5).** The global Next.js body ceiling is 11 MB because of the 10 MB upload; every page except `/admin/branding` keeps
  its own smaller limit from the Content-Length (`lib/web/body-limit.ts`), and chunked bodies are refused everywhere but the two upload
  pages. A streamed route handler for the upload is the cleaner design (not done; see the report).
- **Lab order (M-14).** The FIRST lab step is to prove that an on-demand start of the Users-group task reaches EVERY signed-in session
  (console and each RDP): the agent logs "helper started" and "N account result(s) read" per cycle, which shows it. If it does not, the
  fallback is the WTS route (a signed service host calling `WTSQueryUserToken` / `CreateProcessAsUser`, F-1 signing). Note: `query user`
  shows a locked console as `Active`; lock detection rests on `LogonUI` running in that session (UNVERIFIED).
## 15. Review fix round 2 (`w1-review.md` "Re-review 1")

- **Older servers (N-1).** See section 14: the capability is a header; a refused report is retried once without it.
- **Results per real owner (M-R1).** Result files are counted per their OWNER (at most 5 newest each); a file whose owner is not the
  SID in its name is removed unread, so nobody can push another user's results out with forged names or future timestamps.
- **Old agents named (M-R3).** On the status board a computer whose agent is older than 0.3.0 says "the agent ... is too old for
  wallpaper and screensaver: reinstall it", instead of only "waiting for the computer".
- **Busy is not failed (M-R4).** A 503 / 429 / no answer from the image route leaves the computer `downloading` (the rollout stays open)
  and it fetches the image at the next check-in. A default-mode account that only drifted no longer keeps the fast check-in hint
  (migration `20261021000057`).
- **Known limit (M-R5).** For a computer MOVED into a policy's scope (a new location, cluster or region), the delivery measurement still
  starts at the version's publication; such computers are usually not counted (not "online at publish" for that moment), but the number
  can overstate their delay.