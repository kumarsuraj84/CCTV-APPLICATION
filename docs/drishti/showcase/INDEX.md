# Showcase screenshots

Every screen of the DEMO organisation at three sizes. File name `NN-name.png` in each folder: [desktop-1920/](desktop-1920/), [desktop-1366/](desktop-1366/), [mobile-390/](mobile-390/). How they were made and what is real or simulated: [README.md](README.md).

| # | Screen | Signed in as | What this shows |
|---|---|---|---|
| 01 | [Sign in](desktop-1366/01-login.png) | nobody | The sign-in page every person starts from (no public sign-up). |
| 02 | [Two-step sign-in set-up](desktop-1366/02-mfa-enrol.png) | operator | Setting up the authenticator app; the key and QR code are masked in this picture. |
| 03 | [Home](desktop-1366/03-home.png) | owner | The status roll-up for the super administrator: cameras, NVRs and devices across all 14 demo locations. |
| 04 | [Locations](desktop-1366/04-locations.png) | owner | Every location the person may see, with camera and device health per location. |
| 05 | [Location detail (Patna Boring Road)](desktop-1366/05-location-detail.png) | owner | One location: its NVR, cameras (one offline on purpose) and devices. |
| 06 | [Camera Live](desktop-1366/06-live-landing.png) | owner | The live view starting point: regions, clusters and locations to open. |
| 07 | [Camera Live wall (Patna Boring Road)](desktop-1366/07-live-wall.png) | owner | The live wall of one location; the video is the generated development test picture (DEMO_VIDEO), not a real camera. |
| 08 | [Camera Playback](desktop-1366/08-playback.png) | owner | Recorded playback: the day calendar and timeline of one camera (recordings reported by a pretend NVR, with a gap on one day). |
| 09 | [Camera Grouping](desktop-1366/09-groups.png) | owner | Camera groups across locations (a group never widens anyone's access). |
| 10 | [Camera group (Demo Patna wall)](desktop-1366/10-group-detail.png) | owner | One group with its cameras from two locations. |
| 11 | [Device Dashboard](desktop-1366/11-device-dashboard.png) | operator | Central monitoring: OK / NOT OK / UNKNOWN / STALE / MAINTENANCE per device, each with its reason and evidence time. |
| 12 | [Incidents](desktop-1366/12-incidents.png) | operator | One incident per root cause: the Ranchi location outage is ONE incident on its router with the devices behind it suppressed. |
| 13 | [Availability](desktop-1366/13-availability.png) | operator | Availability over known time only, with the unknown coverage shown separately (monitoring of the demo started when it was built). |
| 14 | [Maintenance windows](desktop-1366/14-maintenance.png) | owner | A window in progress (Noida switch and its dependants), a weekly window, and one ended early. |
| 15 | [Checks and dependencies](desktop-1366/15-checks-dependencies.png) | owner | Which checks run on each device of a location and the network parent each one depends on. |
| 16 | [Endpoints](desktop-1366/16-endpoints.png) | owner | The enrolled Windows PCs (simulated agents): last check-in, OS, disk, pending restart, enrolment tokens. |
| 17 | [Endpoint detail (DEMO-LKO-BO-01)](desktop-1366/17-endpoint-detail.png) | owner | One PC's telemetry: hardware, OS, disk (6 % free on purpose), updates, software, check-ins. |
| 18 | [Wallpaper and screensaver](desktop-1366/18-wallpaper.png) | owner | The image library, the organisation policy and the head-office override, and the status board with a mix of reported states. |
| 19 | [Wallpaper policy editor](desktop-1366/19-wallpaper-policy.png) | owner | The organisation policy: image, style, screensaver and lock, with its version history. |
| 20 | [Fleet changes](desktop-1366/20-fleet.png) | owner | The approved library and the rollouts: one finished (one failure), one in its canary soak, one waiting for approval. |
| 21 | [Fleet library item](desktop-1366/21-fleet-artifact.png) | owner | An approved (simulated) package: SHA-256, definition, detection rule, review. |
| 22 | [New rollout wizard](desktop-1366/22-fleet-new-rollout.png) | admin | Planning a rollout: scope, canary, batches, stop rules and approval. |
| 23 | [Rollout detail (Bihar, finished)](desktop-1366/23-fleet-rollout-done.png) | owner | A finished rollout: canary first, then batches; per-computer states with one simulated failure. |
| 24 | [Rollout detail (UP West, in progress)](desktop-1366/24-fleet-rollout-canary.png) | owner | A rollout whose canary is verified and is now soaking before the next batch. |
| 25 | [Rollout waiting for approval (Delhi NCR)](desktop-1366/25-fleet-rollout-approval.png) | owner | A rollout created by the administrator, waiting for a second person to approve it. |
| 26 | [Wi-Fi inventory](desktop-1366/26-wifi.png) | operator | Access points, routers and switches with what their documentation says they support (nothing tested on a device). |
| 27 | [Users](desktop-1366/27-users.png) | owner | The dummy people of every role. |
| 28 | [Access editor (Area Manager Bihar)](desktop-1366/28-access-editor.png) | owner | One person's grants: capabilities at a cluster scope, with the effect previewed before saving. |
| 29 | [Access review](desktop-1366/29-access-review.png) | owner | The review of access moved over from the old rules (none in the demo organisation, which never had the old rules). |
| 30 | [Monitoring](desktop-1366/30-monitoring.png) | owner | NVR and camera monitoring (Release 1 monitor of the running worker): NVR down, camera offline. |
| 31 | [Health](desktop-1366/31-health.png) | owner | The installation's health for super administrators: database, Vault, gateway, worker, migrations, disk. |
| 32 | [Locations and NVRs](desktop-1366/32-admin-locations.png) | owner | The location list with their NVRs and cameras, by region and cluster. |
| 33 | [Location administration (Gaya, two NVRs)](desktop-1366/33-admin-location-detail.png) | owner | A location with two NVRs: one up, one down on purpose. |
| 34 | [NVR detail (Gaya first floor, down)](desktop-1366/34-admin-nvr-detail.png) | owner | One NVR: address, login (password write-only), cameras, and why it is down. |
| 35 | [Add NVR](desktop-1366/35-add-nvr.png) | owner | Adding an NVR: cluster, location, address, ports, login. |
| 36 | [Regions and clusters](desktop-1366/36-regions.png) | owner | The hierarchy: 2 regions, 4 clusters. |
| 37 | [Assets](desktop-1366/37-assets.png) | owner | The asset inventory: routers, switches, access points, servers, attendance and footfall machines, PCs. |
| 38 | [Asset detail (Demo ERP server)](desktop-1366/38-asset-detail.png) | owner | One asset with its identity, dependencies and endpoints. |
| 39 | [Add Device](desktop-1366/39-add-device.png) | owner | Adding a monitored device. |
| 40 | [Import](desktop-1366/40-import.png) | owner | The CSV import of locations and NVRs (preview before anything is saved). |
| 41 | [Audit log](desktop-1366/41-audit.png) | owner | Every administrative action of the demo set-up, with who, what and when. |
| 42 | [Account security](desktop-1366/42-account-security.png) | owner | A person's own sign-in security: password, two-step sign-in, sessions. |
| 43 | [What a camera-only viewer sees](desktop-1366/43-viewer-home.png) | viewer | The Demo Store Viewer (live and playback at two locations): the menu shows only CCTV items, no IT pages. |
| 44 | [Camera-only viewer: Live](desktop-1366/44-viewer-live.png) | viewer | The same viewer's live view: only the two locations granted. |
| 45 | [Area manager: only their cluster](desktop-1366/45-manager-locations.png) | manager_bihar | The Bihar area manager sees only the Bihar cluster's locations. |
| 46 | [Area manager: Device Dashboard](desktop-1366/46-manager-devices.png) | manager_bihar | The same manager's device view, limited to the Bihar cluster. |
| 47 | [Auditor: audit log only](desktop-1366/47-auditor-audit.png) | auditor | The Demo Auditor holds only the audit-log right (and IT read): the admin menu shows only Audit log. |
