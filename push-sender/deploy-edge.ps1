$ErrorActionPreference='Stop'
$d=Join-Path $env:LOCALAPPDATA DispatchHub
$pub=(Get-Content "$d\public.txt" -Raw).Trim()
$secret=Get-Content "$d\vapid.dpapi" | ConvertTo-SecureString
$runtime=(Get-Content "$d\node-path.txt" -Raw).Trim()
if(!$runtime){$runtime=Join-Path (Get-AppxPackage OpenAI.CodexPrimaryRuntime | Select-Object -First 1).InstallLocation 'dependencies\node\bin\node.exe'}
if(!(Test-Path $runtime)){throw 'Node 20+ required'}
$access=Read-Host 'Paste temporary Supabase personal access token (hidden)' -AsSecureString
if(!$access.Length){throw 'Canceled'}
try {
  $payload=@{token=([Net.NetworkCredential]::new('',$access)).Password.Trim(); priv=([Net.NetworkCredential]::new('',$secret)).Password;pub=$pub}
  $payload | ConvertTo-Json -Compress | & $runtime "$PSScriptRoot\deploy-edge.mjs"
  if($LASTEXITCODE -ne 0){throw 'Deployment incomplete'}
} finally { $payload=$null; $secret.Dispose();$access.Dispose() }


