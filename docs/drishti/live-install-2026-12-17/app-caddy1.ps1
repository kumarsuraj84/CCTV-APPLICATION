$ErrorActionPreference='Stop'
$r='D:\Citykart_Applications\Citykart_Drishti_App'
# 1. PORTS.md: backup, then append (before any port is used)
$p='D:\Citykart_Applications\PORTS.md'
Copy-Item $p "$p.bak_before_drishti_20261217" -Force
$add=[IO.File]::ReadAllText("$r\ports-add.txt").Replace("`r`n","`n")
$old=[IO.File]::ReadAllText($p)
if($old -notmatch '\| 3214 \|'){ [IO.File]::WriteAllText($p, $old.TrimEnd("`r","`n") + $add.Replace("`n","`r`n"), (New-Object Text.UTF8Encoding($false))) }
'PORTS.md lines with Drishti: ' + ((Get-Content $p | Select-String 'Citykart Drishti').Count)
# 2. the site file in our own folder (inert until the import line exists)
New-Item -ItemType Directory -Force "$r\caddy\logs" | Out-Null
$c=[IO.File]::ReadAllText("$r\drishti-lan-http.caddy").Replace("`r`n","`n")
[IO.File]::WriteAllText("$r\caddy\drishti.caddy",$c,(New-Object Text.ASCIIEncoding))
Remove-Item "$r\drishti-lan-http.caddy","$r\ports-add.txt"
# 3. candidate Caddyfile = the CURRENT live file + one import line
$live='D:\Citykart_Tools\caddy\Caddyfile.skillkart'
$cand='D:\Citykart_Tools\caddy\Caddyfile.skillkart.new-drishti'
$txt=[IO.File]::ReadAllText($live).Replace("`r`n","`n").TrimEnd("`n")
$txt += "`n`n# CityKart Drishti's site (plain http on the office network for now, 10.0.1.98:3214). The *.caddy file in that folder belongs to Drishti (change it only with reload-caddy.ps1).`nimport D:/Citykart_Applications/Citykart_Drishti_App/caddy/*.caddy`n"
[IO.File]::WriteAllText($cand,$txt,(New-Object Text.ASCIIEncoding))
'candidate written: ' + (Get-Item $cand).Length + ' bytes (live is ' + (Get-Item $live).Length + ')'
