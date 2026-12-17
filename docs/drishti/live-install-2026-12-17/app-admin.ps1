param([switch]$Dry)
$ErrorActionPreference='Continue'
$r='D:\Citykart_Applications\Citykart_Drishti_App'
$rel='D:\Citykart_Applications\Citykart_Drishti_App\app\releases\20261217-1717-nogit'
$rng=[Security.Cryptography.RandomNumberGenerator]::Create(); $b=New-Object byte[] 18; $rng.GetBytes($b)
$pw=([Convert]::ToBase64String($b) -replace '[+/=]','x') + 'Aa1!'
$f="$r\config\first-admin-onetime.txt"
Set-Content $f $pw -NoNewline -Encoding ascii
icacls $f /inheritance:r /grant:r 'BUILTIN\Administrators:F' 'NT AUTHORITY\SYSTEM:F' | Out-Null
$env:DRISHTI_FIRST_ADMIN_PW=$pw
Set-Location $rel
$a=@('scripts\create-first-admin.mjs','--env-file',"$r\config\web.env",'--email','ankur.pahwa@citykartstores.com','--name','Ankur Pahwa','--password-env','DRISHTI_FIRST_ADMIN_PW'); if($Dry){$a+='--dry-run'}
& 'C:\Program Files\nodejs\node.exe' @a 2>&1 | ForEach-Object { $_.ToString() }
'exit=' + $LASTEXITCODE
Remove-Item Env:DRISHTI_FIRST_ADMIN_PW
