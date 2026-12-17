$r='D:\Citykart_Applications\Citykart_Drishti_App'
cmd /c rmdir "$r\app\current"
'current junction exists: ' + (Test-Path "$r\app\current")
foreach($s in 'DrishtiPostgrest','DrishtiAuth','DrishtiGo2rtc','DrishtiWorker','DrishtiGateway','DrishtiWeb'){ sc.exe config $s start= delayed-auto | Out-Null }
Remove-Item "$r\update-state" -Recurse -Force -ErrorAction SilentlyContinue
Get-Service Drishti* | ForEach-Object { $_.Name + ' ' + $_.Status + ' ' + $_.StartType }
