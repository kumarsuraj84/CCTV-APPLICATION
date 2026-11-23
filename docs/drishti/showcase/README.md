# Drishti showcase (demo estate and screenshots)

A believable, entirely fictional estate for a management presentation, built in the **local** database only, inside the one DEMO
organisation ("DEMO organisation (sample data)", slug `demo-sample-data`). Nothing else in the database is touched; every address the
app may contact is `127.0.0.1` (this computer). The screenshots are in `desktop-1920/`, `desktop-1366/` and `mobile-390/`; what each one
shows is in [INDEX.md](INDEX.md).

## What is in it

| Part | Content |
|---|---|
| People | Demo Platform Owner (super administrator), Demo Administrator, Demo IT Operator, Demo Area Manager Bihar and Demo Area Manager UP West (each one cluster), Demo Store Viewer (live and playback at two locations only), Demo Auditor (audit log only). Dummy passwords only in the git-ignored `.superpowers/sdd/drishti2/showcase-credentials.local.txt`. |
| Hierarchy | 2 regions, 4 clusters, 14 locations (12 stores, a head office, a distribution centre). |
| CCTV | 15 NVRs, 77 cameras, 4 camera groups. Two NVRs are down on purpose (Ranchi, Gaya first floor); one camera each at Patna Boring Road and Muzaffarpur is reported offline by its NVR. |
| Devices | 75 devices (routers as location uplinks, switches, NETGEAR access points, attendance machines, footfall counters, servers, a printer, a UPS without an address) with network dependencies. |
| Endpoints | 30 simulated Windows PCs enrolled with the enrolment-token flow: 25 checking in, 2 at Ranchi that went silent, 2 never checked in, 1 revoked; one open enrolment token. |
| Wallpaper | 2 generated images, an organisation policy and a head-office override; reported states: verified, waiting for sign-in, policy conflict, failed, staged, downloading, awaiting verification, waiting for the computer. |
| Fleet | An approved simulated package (not an installer) and one waiting for review; rollouts: Bihar finished with one simulated failure, UP West in its canary soak, Delhi NCR waiting for approval. |
| Monitoring | 207 checks: the Ranchi location cut off (one incident on its router, five devices suppressed), one attendance machine down alone, a flapping footfall counter, an ERP certificate expiring in 9 days, low disk / pending restart / old patches on PCs, one STALE access point, UNKNOWN devices, a maintenance window in progress at Noida, a weekly window and one ended early. |

## Commands

```
npm run demo:showcase                 build it (does nothing when it is already there)
npm run demo:showcase -- --fresh      remove the DEMO organisation and build it again (new dummy passwords)
npm run demo:showcase -- --reset      remove the DEMO organisation and everything in it, and nothing else (stop the live script first)
npm run demo:showcase:live            keep it alive while it is shown (Ctrl+C to stop; --minutes=N to stop by itself)
npm run demo:showcase:capture         take the screenshots (-- --only=11,12 for some of them)
```

Needs the local stack (`npm run db:start`) and the app (`npm run dev`). The live script runs the pretend NVRs and devices on
127.0.0.1 (ports 18601-18899), the simulated agents' check-ins every 4 minutes, and the central monitoring evaluation of the DEMO
organisation every 15 s under its own lease `central:showcase` (only when no worker has evaluated the DEMO organisation in the last
minute). Live video also needs the gateway (`npm run gateway`) and go2rtc with `DEMO_VIDEO=1` (generated test picture).

## Recapturing

Start a headless Edge with its own empty profile, then run the capture:

```
"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --headless=new --remote-debugging-port=9561 --user-data-dir=%TEMP%\edge-showcase --no-first-run --hide-scrollbars about:blank
npm run demo:showcase:capture
```

Each person signs in in a new browser context. Desktop pictures are cut at 2,400 px height, phone pictures at 6,000 px. The MFA key
and QR code are masked. `capture-report.json` lists every picture with its size, horizontal overflow and console errors.

## Real or simulated

The screens, the database, the access rules, the enrolment / check-in / branding / fleet code, the central monitoring engine and the
Release 1 monitor are the real application. Simulated: the Windows agents (TypeScript simulator, no Windows), the NVRs and devices
(loopback fakes), the video (generated test picture), the fleet signer (in-process with a key made by the seed), the package bytes.
Nothing on real Windows was verified by this showcase.
