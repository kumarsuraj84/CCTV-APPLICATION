$ErrorActionPreference='Stop'
$dir='C:\Users\User2\AppData\Local\Temp\claude\aa80368beaf6c2a8\59e563bf-1d69-4629-b36b-ad40a3dc21ff\scratchpad\deck'
. "$dir\lib.ps1"
$img="$dir\img"
$outFile='D:\ANKUR AI PROJECTS\CCTV MONITORING TOOL\docs\drishti\showcase\Drishti-management-briefing.pptx'
$FOOT='Drishti   |   Management briefing   |   Sample data only (DEMO organisation)'
$CH=@('Overview','CCTV Monitoring','Device Monitoring','Windows PCs','Access and control','How it works and status')
$GRP=@('1  Overview','2  CCTV Monitoring','3  Device Monitoring','4  Windows PCs','5  Access and control','6  How it works and status')

$ppt=New-Object -ComObject PowerPoint.Application
$p=$ppt.Presentations.Open("$dir\template.pptx",$false,$false,$false)
$LC=$p.SlideMaster.CustomLayouts.Item(12)   # CONTENT
$LB=$p.SlideMaster.CustomLayouts.Item(7)    # Blank
foreach ($sh in $LC.Shapes) { if ($sh.Name -eq 'Text 2') { $sh.TextFrame.TextRange.Text=$FOOT; $sh.TextFrame.TextRange.Font.Color.RGB=(C $MUTE); $sh.TextFrame.TextRange.Font.Size=[single]9 } }
$script:n=0
$script:sec=@{1=1}

function NewSlide($title,$take,$group,$notes) {
  $script:n++
  $s=$p.Slides.AddSlide($script:n,$LC)
  $s.Shapes.Title.TextFrame.TextRange.Text=$title
  if ($take) { $null=Txt $s 0.6 1.2 12.13 0.35 $take 14 $false $MUTE }
  $null=Txt $s 7.2 0.14 5.53 0.25 ($group.ToUpper()) 9.5 $true $MUTE 'Calibri' 3
  if ($notes) { SetNotes $s $notes }
  return $s
}
# A screenshot slide: picture left, "what you see / why it matters" right.
function ShotSlide($g,$file,$title,$take,$see,$why,$src) {
  $s=NewSlide $title $take $GRP[$g-1] ("Source: " + $src + ". Sample data (DEMO organisation), not live CityKart locations.")
  $pic=$s.Shapes.AddPicture("$img\$file.jpg",0,-1,0.6*72,1.75*72,7.9*72,4.44*72)
  $pic.Line.Visible=-1; $pic.Line.ForeColor.RGB=(C $LINE); $pic.Line.Weight=0.75
  $null=Box $s 8.75 1.75 3.98 4.44 $WHITE $LINE 0.75
  $null=Box $s 8.75 1.75 3.98 0.04 $RED $null
  $null=Txt $s 8.92 1.9 3.64 0.28 'What you see' 12.5 $true $INK
  $b=Bullets $s 8.92 2.25 3.64 2.5 $see 11.5 6
  $null=Txt $s 8.92 4.78 3.64 0.28 'Why it matters' 12.5 $true $RED
  $null=Txt $s 8.92 5.1 3.64 1.0 $why 11.5 $false $INK
  Note $s 'Sample data: every picture comes from the DEMO organisation, built for this briefing.'
  return $s
}
function Divider($g,$title,$desc,$nums) {
  $script:n++
  $script:sec[$g]=$script:n
  $s=$p.Slides.AddSlide($script:n,$LB)
  $null=Box $s 0.9 1.5 1.5 1.5 $INK $null
  $null=Box $s 0.8 1.4 1.5 1.5 $RED $null
  $null=Txt $s 0.8 1.4 1.5 1.5 ([string]$g) 66 $true $WHITE 'Cambria' 2 3
  $null=Txt $s 2.9 1.55 9.8 0.9 $title 38 $true $INK 'Cambria' 1 3
  $null=Txt $s 2.9 2.5 9.8 0.5 $desc 16 $false $MUTE
  $null=Box $s 0.8 3.75 11.93 1.7 $WHITE $LINE 0.75
  $x=1.1
  foreach ($nm in $nums) {
    $null=Txt $s $x 3.95 3.6 0.8 $nm[0] 40 $true $RED 'Cambria' 1 3
    $null=Txt $s $x 4.8 3.6 0.6 $nm[1] 11 $false $INK
    $x+=3.95
  }
  # progress line
  $null=Box $s 0.8 6.45 11.93 0.03 $LINE $null
  $step=11.1/($CH.Count-1)
  for ($i=0;$i -lt $CH.Count;$i++) {
    $cx=0.8+$step*$i
    $dot=Box $s ($cx-0.08) 6.385 0.16 0.16 $(if($i -eq ($g-1)){$RED}elseif($i -lt ($g-1)){$INK}else{$WHITE}) $(if($i -gt ($g-1)){$GREY}else{$null}) 1 9
    $null=Txt $s ($cx-1.0) 6.62 2.0 0.4 $CH[$i] 9.5 $(($i -eq ($g-1))) $(if($i -eq ($g-1)){$RED}else{$MUTE}) 'Calibri' 2
  }
  SetNotes $s 'Chapter break. The three numbers come from the application overview and the sample screens in this chapter.'
  return $s
}

# ---------- 1  Welcome ----------
$script:n++
$s=$p.Slides.AddSlide($script:n,$LB)
$null=Txt $s 0.8 0.8 11 0.3 'CITYKART   |   IT AND SECURITY OPERATIONS' 11 $true $RED
$null=Txt $s 0.8 1.5 5.5 1.5 'Drishti' 66 $true $RED 'Cambria' 1 3
$null=Txt $s 0.8 3.0 11.5 0.6 'One place to watch cameras, devices and Windows PCs' 28 $true $INK 'Cambria'
$null=Txt $s 0.8 3.75 11.5 0.4 'What the application does, how it looks and how it works' 16 $false $MUTE
$pill=Box $s 0.8 4.4 4.2 0.42 $null $RED 1.5 5
$pill.TextFrame.TextRange.Text='Management briefing, November 2026'; $pill.TextFrame.TextRange.Font.Name='Calibri'; $pill.TextFrame.TextRange.Font.Size=[single]12; $pill.TextFrame.TextRange.Font.Bold=-1; $pill.TextFrame.TextRange.Font.Color.RGB=(C $RED)
$null=Txt $s 0.8 5.05 11.5 0.4 'Every screen in this deck is real application output on sample data (a DEMO organisation): no live CityKart location or person is shown.' 12 $false $INK
$null=Box $s 0.8 6.2 11.93 0.02 $LINE $null
for ($i=0;$i -lt $CH.Count;$i++) { $null=Txt $s (0.8+$i*2.0) 6.35 1.9 0.5 ("{0}  {1}" -f ($i+1),$CH[$i]) 10 $true $(if($i -eq 0){$RED}else{$MUTE}) }
SetNotes $s 'Source: Drishti application (branch feat/drishti-release-2) and the DEMO showcase estate (docs/drishti/showcase). Sample data only.'

# ---------- 2  What Drishti is ----------
$s=NewSlide 'One application replaces separate tools for every location' 'One sign-in and one menu; each person sees only the places and rights they have been given.' $GRP[0] 'Source: docs/drishti/APP-OVERVIEW-FOR-AI.md (owner business context: about 216 locations plus head office and distribution centres, about 4,600 cameras on Hikvision NVRs; replaces the older CCTV Hub).'
$y=Panel $s 0.6 1.75 7.55 4.4 'Four jobs'
$b=Bullets $s 0.78 $y 7.2 3.7 @('Authorised CCTV|: live viewing and recorded playback now; exports later. Each right is granted separately.','Central monitoring|: cameras, NVRs, servers, attendance machines, footfall counters and Wi-Fi equipment, with honest states.','IT support for Windows PCs|: inventory, wallpaper and screensaver for every user, controlled and approved changes; remote support is planned.','Early warning|: failed, unreachable, unknown and stale are different things and are never mixed up.') 12 9
$y=Panel $s 8.4 1.75 4.33 4.4 'The estate it is built for'
$st=@(@('216','locations, plus head office and distribution centres'),@('~4,600','CCTV cameras on Hikvision NVRs'),@('28','rights that can be granted one by one'),@('1','web application replacing the older CCTV Hub'))
$yy=$y+0.05
foreach ($it in $st) { $null=Txt $s 8.55 $yy 1.45 0.6 $it[0] 24 $true $RED 'Cambria' 1 3; $null=Txt $s 10.05 $yy 2.55 0.6 $it[1] 11 $false $INK 'Calibri' 1 3; $yy+=0.88 }
Note $s 'Counts are CityKart business context from the application overview. Fixed rules: English only, the word "Location", export for IT administrators only, archive never delete.'

# ---------- 3  Where we stand ----------
$s=NewSlide 'Where we stand: cameras built, Windows awaits a real-PC pilot' 'Release 1 (CCTV) is built; Release 2 (Windows and central monitoring) is built up to central monitoring.' $GRP[0] 'Source: build record of branch feat/drishti-release-2 (docs/drishti/RELEASE-2-TRACKER.md) at 23 Nov 2026. Status words are the build team''s record: Done = built and independently reviewed on test data; nothing has been run on real Windows PCs yet.'
$null=Tbl $s 0.6 1.75 @(5.95,1.35) @(
 @('Release 1: live, playback, grouping, rights, basic monitoring','Done'),
 @('Windows agent: enrolment, identity, check-in','Done'),
 @('Wallpaper and screensaver for all PC users','Done'),
 @('Controlled fleet changes (approved, signed, verified)','Done'),
 @('Central IT monitoring: incidents, availability','In progress'),
 @('CCTV exports, quotas, recording health','Open'),
 @('Remote support','Open'),
 @('NETGEAR Wi-Fi management','Open'),
 @('Alerts, incident notices, reports','Open'),
 @('Guarded Windows deployment','Open'),
 @('Final integration, pilot checklist, handover','Open')) @('Step','Status') 0.37 10.5 $null 2
$null=Tbl $s 8.15 1.75 @(3.23,1.35) @(
 @('Try it on real PCs at a pilot location','Open'),
 @('Production servers, TLS, signing key store','Open'),
 @('Owner decision: who sees policy names','Open'),
 @('Unreachable NVRs and login refusals to look into','Open'),
 @('Review of the last monitoring fixes','In progress')) @('Point for management','Status') 0.74 10.5 $null 2
Note $s 'Status as given by the build team. For the Windows items "Done" means built and reviewed on test data, not yet run on a real PC. Next review date to confirm.'

# ---------- 4  Plan on a page ----------
$s=NewSlide 'The application on a page: what it covers' 'Five areas, one menu; the next slides show every one with real screens.' $GRP[0] 'Source: docs/drishti/APP-OVERVIEW-FOR-AI.md and docs/drishti/showcase/INDEX.md (47 screens captured).'
$pn=@(
 @(0.6,1.7,6.0,2.45,'CCTV Monitoring',@('Live|: a grid of cameras per location, enlarge with one click','Playback|: day calendar and timeline, 1x to 16x, stream only','Grouping|: walls of cameras from many locations','Rights|: live, playback and export are granted separately')),
 @(6.73,1.7,6.0,2.45,'Device Monitoring',@('Dashboard|: OK, NOT OK, UNKNOWN, STALE, MAINTENANCE with reason and age','Incidents|: one root cause instead of many alarms','Availability|: over known time, with the unknown shown too','Windows and dependencies|: planned work and network parents')),
 @(0.6,4.3,3.9,2.1,'Windows PCs',@('Agent|: enrol once, check in over HTTPS','Wallpaper|: branding for every user','Fleet changes|: approved, signed, verified','Inventory|: hardware, OS, disk, updates')),
 @(4.7,4.3,3.9,2.1,'Access and control',@('Rights|: capability at a scope','Camera-only people see no IT data','Two-step and fresh sign-in','Audit log of every admin action')),
 @(8.8,4.3,3.93,2.1,'How it is built',@('Separate web, worker, video and signing services','Each with its own limited database role','Every check is made in the database as the person','Windows servers in production (planned)')))
foreach ($q in $pn) { $y=Panel $s $q[0] $q[1] $q[2] $q[3] $q[4]; $null=Bullets $s ($q[0]+0.15) $y ($q[2]-0.3) ($q[3]-0.65) $q[5] 10.5 4 }

# ---------- 5  Phone ----------
$s=NewSlide 'The same application works on a phone as well' 'Four real phone screens (390 px wide); the page is the same, the layout adapts.' $GRP[0] 'Source: docs/drishti/showcase/mobile-390 (03 Home, 11 Device Dashboard, 12 Incidents, 43 camera-only viewer). Some wide tables still scroll sideways on a phone: 10 of 47 screens, listed in the showcase report.'
$ph=@('m-03-home','m-11-device-dashboard','m-12-incidents','m-43-viewer-home'); $px=0.6
foreach ($f in $ph) { $pic=$s.Shapes.AddPicture("$img\$f.jpg",0,-1,$px*72,1.75*72,2.05*72,4.44*72); $pic.Line.Visible=-1; $pic.Line.ForeColor.RGB=(C $LINE); $px+=2.25 }
$null=Box $s 9.75 1.75 2.98 4.44 $WHITE $LINE 0.75; $null=Box $s 9.75 1.75 2.98 0.04 $RED $null
$null=Txt $s 9.9 1.9 2.7 0.28 'Left to right' 12.5 $true $INK
$null=Bullets $s 9.9 2.25 2.7 3.6 @('Home|: what is working now','Device Dashboard|: states with reasons','Incidents|: one cause per outage','Camera-only person|: sees only CCTV') 10.5 6
Note $s 'Known limit: 10 of the 47 screens scroll sideways on a phone (Device Dashboard, Maintenance, Endpoints, policy editor, Fleet and Add Device among them). Not yet fixed.'

# ---------- 2  CCTV ----------
$null=Divider 2 'CCTV Monitoring' 'Authorised live viewing, playback and camera grouping' @(@('216','locations in the estate'),@('~4,600','cameras on Hikvision NVRs'),@('3','separate rights: live, playback, export'))
$null=ShotSlide 2 'd-03-home' 'Home: what is working right now, for the places you may see' 'Cameras, NVRs and devices rolled up by region and cluster across the 216-location estate; here 14 sample locations.' @('Cameras|: live, offline, not checked yet, per region and cluster','Recent problems|: with the reason, an NVR that cannot be reached is not the same as a camera that is off','Rights|: a camera-only person sees only the CCTV section') 'One glance answers "is anything broken?", and the answer never confuses "unreachable from head office" with "failed".' 'docs/drishti/showcase/desktop-1366/03-home.png'
$null=ShotSlide 2 'd-05-location-detail' 'A location: its NVR, every camera and the devices beside them' 'One screen per location, with a Live and a Playback button on each camera.' @('NVR|: state, uptime and time of the last check','Cameras|: Live or Offline, one offline on purpose here','Devices|: attendance machine, footfall counter, router') 'Store and IT staff look at one place, not at five tools.' 'docs/drishti/showcase/desktop-1366/05-location-detail.png'
$null=ShotSlide 2 'd-07-live-wall' 'Live: a wall of cameras, opened only for people who hold the right' 'Light streams for the grid, the full stream when one camera is enlarged.' @('Grid|: sub-streams, hidden tiles are released','Control|: every open stream is re-checked every 15 seconds','Revoking|: a removed right closes video within about a minute') 'Access is enforced all the time, not only when the page opens. Tiles are blank here because the video service was off for this sample; live video from a real head-office NVR was verified separately.' 'docs/drishti/showcase/desktop-1366/07-live-wall.png'
$null=ShotSlide 2 'd-08-playback' 'Playback: pick a day and a camera, watch from the timeline' 'Recorded video from the NVR, at normal speed or up to 16 times faster.' @('Calendar and timeline|: days with recordings, gaps visible','Speeds|: 1x to 16x, stream only, with a per-person budget','Saving a clip|: IT administrators only, after a fresh sign-in') 'Fast review without handing out files. Export jobs, quotas and recording-health checks are the next package.' 'docs/drishti/showcase/desktop-1366/08-playback.png'
$null=ShotSlide 2 'd-09-groups' 'Camera Grouping: one wall for cameras from many locations' 'For example all entrance cameras, or one area manager''s favourite views.' @('Groups|: make, rename, open as a wall','Cameras|: from any location the person may already see','Limit|: a group never widens anyone''s access') 'Useful views without any extra permission to manage.' 'docs/drishti/showcase/desktop-1366/09-groups.png'

# ---------- 3  Devices ----------
$null=Divider 3 'Device Monitoring' 'Honest states, one incident per cause, planned work respected' @(@('5','states: OK, NOT OK, UNKNOWN, STALE, MAINTENANCE'),@('1','incident per root cause'),@('60 s','device check round'))
$null=ShotSlide 3 'd-11-device-dashboard' 'Device Dashboard: five honest states, each with a reason' 'Servers, attendance machines, footfall counters, routers, switches and Wi-Fi access points.' @('States|: OK, NOT OK, UNKNOWN, STALE and MAINTENANCE, never guessed','Evidence|: why, and how old the last proof is','Causes first|: root causes are listed above the affected devices','Rounds|: devices are checked about every 60 seconds') 'IT sees what really needs action, and what is simply not known yet.' 'docs/drishti/showcase/desktop-1366/11-device-dashboard.png'
$null=ShotSlide 3 'd-12-incidents' 'Incidents: a whole location going dark is one incident, not many' 'The Ranchi router outage is one incident; the devices and cameras behind it are suppressed, not separate alarms.' @('Root cause|: the router, with the devices behind it linked','Suppressed|: visible, but not raising their own alarms','Separate faults|: a lone attendance machine or a flapping counter stay separate') 'Fewer, clearer alerts. Notifications by e-mail or message come in the alerts package, not built yet.' 'docs/drishti/showcase/desktop-1366/12-incidents.png'
$null=ShotSlide 3 'd-13-availability' 'Availability: counted over known time, unknown shown beside it' 'Unknown time is never counted as up.' @('Per location|: availability, coverage and unknown time','Honest basis|: a short monitoring history shows low coverage') 'Percentages management can trust, with the gaps visible. Here monitoring of the sample started recently, so coverage is low.' 'docs/drishti/showcase/desktop-1366/13-availability.png'
$null=ShotSlide 3 'd-14-maintenance' 'Maintenance windows: planned work does not raise alarms' 'One-off or weekly, with a time zone; alerts are held, then re-checked at the end.' @('Windows|: in progress, upcoming, ended early','Scope|: a location, a device or a group','Control|: created by administrators after a fresh sign-in, and audited') 'Planned switch or server work stays quiet, and if the fault is still there afterwards it alerts.' 'docs/drishti/showcase/desktop-1366/14-maintenance.png'
$null=ShotSlide 3 'd-15-checks-dependencies' 'Checks and dependencies: what runs, and what depends on what' 'The network parent of each device (router, then switch, then devices) drives the correlation.' @('Checks|: per device, on or off','Parent|: simple selection, loops are refused','Result|: the basis for one incident per root cause') 'Correlation follows the real network, so the right thing is blamed.' 'docs/drishti/showcase/desktop-1366/15-checks-dependencies.png'

# ---------- 4  PCs ----------
$null=Divider 4 'Windows PCs' 'Enrol once, brand every user''s desktop, change software in a controlled way' @(@('30','sample PCs enrolled'),@('8','wallpaper states reported'),@('3','rollouts: finished, canary, awaiting approval'))
$null=ShotSlide 4 'd-16-endpoints' 'Endpoints: each PC enrols once and checks in on its own' 'Online, not checked in lately, never checked in, revoked: one list.' @('Enrol|: a one-time token per location, shown once','Credential|: each PC has its own, rotate or revoke in one click','Check-in|: the PC calls the server over HTTPS; nothing reaches into the PC') 'No remote login to every PC, and a lost or retired PC can be cut off at once.' 'docs/drishti/showcase/desktop-1366/16-endpoints.png'
$null=ShotSlide 4 'd-17-endpoint-detail' 'One PC: hardware, OS, disk, updates and check-in history' 'Where a value is not available, the screen says why.' @('Inventory|: hardware, OS, disk, network, security, updates','Warnings|: low disk (6% free here), restart pending, old patches','History|: every check-in') 'IT knows the state of a PC before the user calls.' 'docs/drishti/showcase/desktop-1366/17-endpoint-detail.png'
$null=ShotSlide 4 'd-18-wallpaper' 'Wallpaper and screensaver: set once, applied for every user of a PC' 'Policies by organisation, region, cluster, location or single PC; the most specific one wins.' @('Library|: upload approved images, previewed','Applied in each user''s own session|, with no passwords collected','Board|: verified, waiting for sign-in, conflict, failed','Verified|: only when read back in the user''s session') 'Branding on every desktop without knowing user names or passwords.' 'docs/drishti/showcase/desktop-1366/18-wallpaper.png'
$null=ShotSlide 4 'd-20-fleet' 'Fleet changes: approved packages and scripts, rolled out in stages' 'An approved library; no free-form commands from the screen.' @('Library|: versioned, checked by a second person, SHA-256 fixed','Rollouts|: a first small group, then batches, stopping on failures','Signed|: by a separate signing service, never by the web app') 'Software and settings can be changed on many PCs with a trail and a brake.' 'docs/drishti/showcase/desktop-1366/20-fleet.png'
$null=ShotSlide 4 'd-23-fleet-rollout-done' 'A rollout: first group, then batches, each PC verified' 'Bihar: finished, with one simulated failure recorded.' @('Per PC|: state and result','Verified|: by a detection rule, not by an exit code alone','Control|: pause, cancel, or stop on a failure threshold') 'Nothing reaches every PC at once, and success is checked, not assumed. A third rollout waits for a second approver.' 'docs/drishti/showcase/desktop-1366/23-fleet-rollout-done.png'

# ---------- 5  Access ----------
$null=Divider 5 'Access and control' 'Who can see and do what, and a record of everything' @(@('28','capabilities that can be granted'),@('7','scopes, from organisation to camera'),@('0','data rights that come from a role alone'))
$null=ShotSlide 5 'd-28-access-editor' 'Access: explicit rights at explicit places, previewed before saving' 'A right is a capability at a scope: organisation, region, cluster, location, NVR, camera or asset.' @('Capabilities|: 28, for example live, playback, export, IT view','Scopes|: seven levels','Safeguards|: nobody changes their own access, the effect is previewed') 'An area manager sees their cluster and nothing else; every grant has a reason and a history.' 'docs/drishti/showcase/desktop-1366/28-access-editor.png'
# three people
$s=NewSlide 'Three people, three menus: each sees only their part' 'Camera-only viewer, area manager and auditor, each signed in to the sample.' $GRP[4] 'Source: docs/drishti/showcase/desktop-1366/43-viewer-home, 45-manager-locations and 47-auditor-audit.png. Sample data.'
$tp=@(@('d-43-viewer-home','Store viewer','Live and playback at two locations; the menu has no IT pages.'),@('d-45-manager-locations','Area manager (Bihar)','Only the Bihar cluster''s locations, with CCTV and IT read.'),@('d-47-auditor-audit','Auditor','Only the audit log (and IT read); the admin menu shows just that.'))
$px=0.6
foreach ($q in $tp) { $pic=$s.Shapes.AddPicture("$img\$($q[0]).jpg",0,-1,$px*72,1.75*72,3.95*72,2.22*72); $pic.Line.Visible=-1; $pic.Line.ForeColor.RGB=(C $LINE); $null=Txt $s $px 4.1 3.95 0.3 $q[1] 13 $true $RED 'Cambria'; $null=Txt $s $px 4.45 3.95 0.8 $q[2] 11 $false $INK; $px+=4.09 }
$null=Box $s 0.6 5.4 12.13 0.8 $WHITE $LINE 0.75; $null=Box $s 0.6 5.4 0.06 0.8 $RED $null
$null=Txt $s 0.85 5.5 11.7 0.6 'A refused camera looks exactly like a missing one. Hiding a menu item is not the security: every page and every action is checked again in the database, as that person.' 12 $false $INK 'Calibri' 1 3
Note $s 'Sample data: every picture comes from the DEMO organisation, built for this briefing.'
$null=ShotSlide 5 'd-36-regions' 'Regions and clusters: the hierarchy that scopes every right' 'Organisation, region, cluster, location, NVR, camera.' @('Structure|: 2 regions and 4 clusters in the sample','Use|: grant or report at any level','Rule|: archive, never delete') 'Rights and reports follow how CityKart is organised.' 'docs/drishti/showcase/desktop-1366/36-regions.png'
$null=ShotSlide 5 'd-41-audit' 'Audit log: who did what, and when' 'Every administrative action and every sign-in event, with filters and search.' @('Actions|: access changes, enrolments, rollouts, policy changes','Sign-ins|: successes, refusals, lock-outs','Reading|: only people with the audit right') 'An answer to "who changed that?" in seconds.' 'docs/drishti/showcase/desktop-1366/41-audit.png'

# ---------- 6  How it works ----------
$null=Divider 6 'How it works and where it stands' 'The parts, the safeguards, what is proven and what is next' @(@('5','services: web, worker, video, signer, database'),@('0','powers of a PC agent to approve a change'),@('3','readiness steps: local, supervised pilot, production'))
$s=NewSlide 'How it works: PCs call in, and every answer is checked' 'Five cooperating services; each has only the database rights it needs.' $GRP[5] 'Source: docs/drishti/ARCHITECTURE.md and APP-OVERVIEW-FOR-AI.md section 3.'
$nodes=@(@(0.6,2.0,3.2,'People','browser or phone',$INK),@(5.05,2.0,3.2,'Drishti web app','pages and actions',$RED),@(9.53,2.0,3.2,'Database','rights checked as the person',$INK),
 @(0.6,3.65,2.75,'Video gateway','go2rtc, signed 90-second token',$INK),@(3.7,3.65,2.75,'Monitoring worker','checks cameras, NVRs, devices',$INK),@(6.8,3.65,2.75,'Windows PC agent','calls in, nothing calls it',$INK),@(9.9,3.65,2.83,'Signing service','separate key, separate role',$INK))
foreach ($q in $nodes) { $bx=Box $s $q[0] $q[1] $q[2] 0.95 $q[5] $null; $bx.TextFrame.TextRange.Text=$q[3]+"`r"+$q[4]; $bx.TextFrame.TextRange.Font.Name='Calibri'; $bx.TextFrame.TextRange.Font.Color.RGB=(C $WHITE); $bx.TextFrame.TextRange.Paragraphs(1).Font.Size=[single][single]13; $bx.TextFrame.TextRange.Paragraphs(1).Font.Bold=-1; $bx.TextFrame.TextRange.Paragraphs(2).Font.Size=[single][single]10 }
function Arr($x1,$y1,$x2,$y2) { $l=$s.Shapes.AddLine($x1*72,$y1*72,$x2*72,$y2*72); $l.Line.ForeColor.RGB=(C $MUTE); $l.Line.Weight=[single]1.75; $l.Line.EndArrowheadStyle=2 }
Arr 3.8 2.475 5.05 2.475; Arr 8.25 2.475 9.53 2.475
Arr 6.65 2.95 4.95 3.65; Arr 6.65 2.95 8.1 3.65; Arr 6.65 2.95 11.3 3.65; Arr 2.0 2.95 2.0 3.65
$stp=@(@('1  A person asks','The server asks the database, as that person, whether they may. Only then does it open video or show data.'),@('2  Workers and PCs call in','The worker probes cameras and devices; each PC calls out over HTTPS. Nothing reaches into a PC.'),@('3  Changes are signed','A change to PCs is approved, signed by a separate service, run once and verified by the PC itself.'))
$sx=0.6
foreach ($q in $stp) { $null=Box $s $sx 4.9 3.95 1.4 $WHITE $LINE 0.75; $null=Box $s $sx 4.9 3.95 0.04 $RED $null; $null=Txt $s ($sx+0.15) 5.0 3.65 0.3 $q[0] 12.5 $true $INK; $null=Txt $s ($sx+0.15) 5.35 3.65 0.9 $q[1] 10.5 $false $INK; $sx+=4.09 }
Note $s 'In production the web app, gateway, worker and video service run as Windows services behind TLS (planned; not yet done).' 6.5

$s=NewSlide 'Safeguards built in from the start' 'The rules that keep cameras, PCs and passwords safe.' $GRP[5] 'Source: docs/drishti/APP-OVERVIEW-FOR-AI.md sections 5 and 3; docs/drishti/fleet-changes.md; docs/drishti/agent-enrolment.md.'
$null=Tbl $s 0.6 1.75 @(3.1,9.03) @(
 @('Explicit rights','Nobody gets data from a role alone. A right is one capability at one place, previewed before saving, with a reason and a history.'),
 @('Checked as the person','Every action is asked of the database as that person. A refused camera looks like a missing one.'),
 @('Passwords','NVR passwords are write-only in the screen and kept encrypted in a vault; every read is logged. PC passwords are never collected.'),
 @('Sign-in','Two-step sign-in for administrators; a fresh sign-in for risky actions; locking after repeated wrong codes.'),
 @('Change control for PCs','Approved library, a second approver for high-risk changes, signed by a separate service, run once, verified by the PC.'),
 @('Separate services','Web, worker, video, PC agent and signer each have their own limited database role; the PC agent cannot create or approve anything.'),
 @('A record','Every administrative action and sign-in event is in the audit log.')) @('Safeguard','What it means') 0.55 11 $null -1
Note $s 'Hiding a menu item is not treated as security: every page and action checks again.'

$s=NewSlide 'What is proven and what is not: nothing is production-ready yet' 'Status words from the build record. Real Windows PCs have not been used; the next step is a supervised pilot.' $GRP[5] 'Source: docs/drishti/RELEASE-2-TRACKER.md and docs/drishti/DELIVERY-STATUS.md at 23 Nov 2026. Status words are the exact words of the build record: Implemented and locally verified / Awaiting Windows validation / Partially implemented / Not implemented.'
$null=Tbl $s 0.6 1.75 @(3.6,2.9,5.63) @(
 @('CCTV: live, playback, grouping, rights, monitoring','Implemented and locally verified','Live video verified on a real head-office NVR; not yet on every location.'),
 @('Windows agent, enrolment, check-in','Awaiting Windows validation','Built and reviewed with a simulated PC; never run on a real PC.'),
 @('Wallpaper and screensaver','Awaiting Windows validation','Per-user helper and read-back need a real multi-user PC.'),
 @('Fleet changes (signed, approved)','Awaiting Windows validation','Signing proven in tests; production key store not built.'),
 @('Central IT monitoring','Partially implemented','Built and re-reviewed; last fixes await a final independent review.'),
 @('Exports, remote support, Wi-Fi management, alerts, deployment','Not implemented','Planned packages, in this order.')) @('Area','Status','Note') 0.62 10.5 $null 2
Note $s 'Locally verified = tested on this computer with test data and simulated PCs. Readiness steps: locally functional, supervised pilot, production ready.'

$s=NewSlide 'Decisions and next steps for management' 'To move from a working demonstration to a supervised pilot.' $GRP[5] 'Source: build team. Dates are to be confirmed by management.'
$null=Tbl $s 0.6 1.75 @(4.2,6.0,1.93) @(
 @('Choose one or two pilot locations and a few PCs','Windows behaviour has only been proven on simulated PCs; a pilot proves it on real ones.','to confirm'),
 @('Approve the production set-up','Windows servers, TLS, and a protected store for the signing key.','to confirm'),
 @('Name the approvers for high-risk PC changes','Every such change needs a second person to approve it.','to confirm'),
 @('Decide who may see policy names across the organisation','Today any IT viewer can; the owner has to decide.','to confirm'),
 @('Confirm the order of the remaining packages','Exports, remote support, Wi-Fi management, alerts, deployment.','to confirm')) @('Decision','Why it matters','Needed by') 0.7 11 $null -1
Note $s 'Next build steps once agreed: final review of central monitoring, then CCTV exports and recording health, then remote support, Wi-Fi, alerts and deployment.'

# sections
for ($g=1;$g -le 6;$g++) { $null=$p.SectionProperties.AddBeforeSlide($script:sec[$g],$GRP[$g-1]) }
$p.SaveAs($outFile)
"saved $outFile slides=$($p.Slides.Count)"
$p.Close(); $ppt.Quit()
