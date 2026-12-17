$c='D:\Citykart_Applications\Citykart_Drishti_App\config'; $o='D:\Citykart_Applications\Citykart_Drishti_App\config'
function Get-Pw($file,$key,$user){ $l=(Get-Content "$c\$file" | Where-Object { $_ -like "$key=*" } | Select-Object -First 1); if(-not $l){throw "no $key"}; $u=$l.Substring($key.Length+1); if($u -notmatch "//$user`:([^@]+)@"){throw "no pw in $file"}; [uri]::UnescapeDataString($Matches[1]) }
Set-Content "$o\authenticator.pwd.tmp" (Get-Pw 'postgrest.env' 'PGRST_DB_URI' 'authenticator') -NoNewline -Encoding ascii
Set-Content "$o\drishti_auth.pwd.tmp" (Get-Pw 'auth.env' 'GOTRUE_DB_DATABASE_URL' 'drishti_auth') -NoNewline -Encoding ascii
'extracted'
