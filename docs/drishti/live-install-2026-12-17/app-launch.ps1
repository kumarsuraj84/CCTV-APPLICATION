$r='D:\Citykart_Applications\Citykart_Drishti_App'
$w="$r\config\web.env"
if(-not (Select-String -Path $w -Pattern '^DRISHTI_WORKER_EXPECTED=' -Quiet)){ Add-Content -Path $w -Value "`nDRISHTI_WORKER_EXPECTED=false" -Encoding ascii }
schtasks /Delete /TN DrishtiFirstUpdate /F 2>$null | Out-Null
schtasks /Create /TN DrishtiFirstUpdate /SC ONCE /ST 23:59 /RU SYSTEM /RL HIGHEST /TR "powershell.exe -NoProfile -ExecutionPolicy Bypass -File $r\app-update.ps1" /F | Out-Null
schtasks /Run /TN DrishtiFirstUpdate | Out-Null
'task started'
