$ErrorActionPreference='Stop'
function Probe {
  foreach($h in 'ckdesk.citykartstores.com','ckam.citykartstores.com','spinwheel.citykartstores.com','gurukul.citykartqrtracking.in'){
    $c = (& curl.exe -sk -o NUL -w '%{http_code}' --max-time 15 --resolve "${h}:443:127.0.0.1" "https://$h/") ; "$h $c" }
  $c=(& curl.exe -sk -o NUL -w '%{http_code}' --max-time 15 https://10.0.1.98:8081/); "office-8081 $c"
}
'--- before'; Probe
$d='D:\Citykart_Tools\caddy'; $live="$d\Caddyfile.skillkart"; $cand="$d\Caddyfile.skillkart.new-drishti"
$a=[IO.File]::ReadAllText($live).Replace("`r`n","`n").TrimEnd("`n"); $b=[IO.File]::ReadAllText($cand)
if(-not $b.StartsWith($a)){ throw 'the live Caddyfile changed since the candidate was made: not replacing' }
Copy-Item $live "$d\Caddyfile.skillkart.bak_before_drishti_20261217" -Force
Copy-Item $cand $live -Force
'--- reload'
& "$d\reload-caddy.ps1" 2>&1 | Select-Object -Last 22
'reload exit=' + $LASTEXITCODE
'--- after'; Probe
