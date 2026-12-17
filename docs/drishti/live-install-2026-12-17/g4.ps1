$g='C:\Windows\Temp\g2new\go2rtc.exe'; $t='C:\Windows\Temp\g2new'
'version: ' + ((& $g -version 2>&1) -join ' ')
"api:`n  listen: `"127.0.0.1:19849`"`n  username: `${TU:}`n  password: `${TP:}`n  local_auth: true`nrtsp:`n  listen: `"`"`nwebrtc:`n  listen: `"`"`nstreams: {}`n" | Set-Content "$t\a.yaml" -Encoding ascii
$env:TU='tu'; $env:TP='tp'
$p = Start-Process $g -ArgumentList '-config',"$t\a.yaml" -PassThru -WindowStyle Hidden; Start-Sleep 3
'nologin=' + (curl.exe -s -o NUL -w '%{http_code}' http://127.0.0.1:19849/api/streams) + ' login=' + (curl.exe -s -o NUL -w '%{http_code}' -u tu:tp http://127.0.0.1:19849/api/streams)
Stop-Process $p.Id -Force
