# Keeps the standalone Leadscan tools worker running on this Windows machine:
#  - SSH tunnel 127.0.0.1:25432 -> <SshHost>:15432 (the Leadscan database), reopened whenever it drops
#  - apps/worker-browser with .data/leadscan-worker.env (set FB_HEADLESS=false there to watch the Chrome windows);
#    the worker exits by itself after 3 minutes without the database, and is started again here
# Checks every 20 seconds and writes .data/leadscan-keepalive.log. Only one copy runs at a time: a second one exits.
# Normally started by the "LeadscanWorker" scheduled task (install-leadscan-autostart.ps1), at logon and every 5 minutes.
#   powershell -ExecutionPolicy Bypass -WindowStyle Hidden -File scripts\windows\leadscan-keepalive.ps1 [-Root C:\path\to\seeding_project]
# To stop: create .data\leadscan-keepalive.stop — the script then ends the worker and the tunnel and exits.
# The scheduled task starts it again within 5 minutes: to stop for good, also run install-leadscan-autostart.ps1 -Remove.
param(
  [string]$Root = (Split-Path (Split-Path $PSScriptRoot)),
  [string]$SshHost = 'medusa-vps',
  [int]$LocalPort = 25432,
  [int]$RemotePort = 15432
)
$ErrorActionPreference = 'Continue'
Set-Location $Root
$data = Join-Path $Root '.data'
$logFile = Join-Path $data 'leadscan-keepalive.log'
$stopFile = Join-Path $data 'leadscan-keepalive.stop'
$stateFile = Join-Path $data 'leadscan-worker-processes.json'

function Write-Log($msg) { Add-Content -Path $logFile -Value ('{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg) -Encoding utf8 }

$mutex = New-Object System.Threading.Mutex($false, 'Local\LeadscanKeepalive')
$owned = $false
try { $owned = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
if (-not $owned) { exit 0 }

$node = (Get-Command node.exe).Source
$ssh = (Get-Command ssh.exe).Source
Remove-Item $stopFile -ErrorAction SilentlyContinue

function Test-Tunnel { [bool](Get-NetTCPConnection -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue) }
function Get-Worker {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match 'leadscan-worker\.env' -and $_.CommandLine -match 'worker-browser' }
}
function Save-State($tunnelPid, $workerPid) {
  $rev = "$(& git -C $Root rev-parse HEAD 2>$null)"
  [ordered]@{ workerPid = $workerPid; tunnelPid = $tunnelPid; keepalivePid = $PID
    revision = $rev.Substring(0, [Math]::Min(7, $rev.Length)); commit = $rev; timestamp = (Get-Date).ToUniversalTime().ToString('o') } |
    ConvertTo-Json | Set-Content -Path $stateFile -Encoding utf8
}

$tunnel = $null
$tunnelPid = $null
$workerPid = $null
$stateSaved = $false
Write-Log "keepalive started (PID $PID, root $Root)"
while (-not (Test-Path $stopFile)) {
  try {
    if (-not (Test-Tunnel)) {
      if ($tunnelPid) { Write-Log "tunnel down (ssh PID $tunnelPid): reopening" }
      if ($tunnel -and -not $tunnel.HasExited) { Stop-Process -Id $tunnel.Id -Force -ErrorAction SilentlyContinue }
      $tunnelPid = $null
      $ts = Get-Date -Format 'yyyyMMdd-HHmmss'
      $tunnel = Start-Process -FilePath $ssh -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $data "leadscan-ssh-$ts.stdout.log") -RedirectStandardError (Join-Path $data "leadscan-ssh-$ts.stderr.log") `
        -ArgumentList @('-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=20',
          '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', '-o', 'TCPKeepAlive=yes',
          '-L', "127.0.0.1:${LocalPort}:127.0.0.1:${RemotePort}", $SshHost)
      for ($i = 0; $i -lt 40 -and -not (Test-Tunnel) -and -not $tunnel.HasExited; $i++) { Start-Sleep -Milliseconds 750 }
      if (-not (Test-Tunnel)) { Write-Log 'tunnel did not open; retrying in 20s'; Start-Sleep 20; continue }
      $tunnelPid = $tunnel.Id
      Write-Log "tunnel up (ssh PID $tunnelPid)"
    }
    if (-not (Get-Worker)) {
      if ($workerPid) { Write-Log "worker PID $workerPid exited: restarting" }
      $ts = Get-Date -Format 'yyyyMMdd-HHmmss'
      $base = Join-Path $data "leadscan-worker-$(& git -C $Root rev-parse --short HEAD 2>$null)-$ts"
      # Hidden console only: Playwright still shows the Chrome windows when FB_HEADLESS=false.
      $w = Start-Process -FilePath $node -WorkingDirectory $Root -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput "$base.stdout.log" -RedirectStandardError "$base.stderr.log" `
        -ArgumentList @('--env-file=.data/leadscan-worker.env', '--import', 'tsx', 'apps/worker-browser/src/main.ts')
      $workerPid = $w.Id
      Write-Log "worker started (PID $workerPid), log $base.stdout.log"
      Save-State $tunnelPid $workerPid
      $stateSaved = $true
    }
    if (-not $stateSaved) {
      # Started while a tunnel and worker were already running (e.g. after this script was killed): adopt them.
      if (-not $tunnelPid) { $tunnelPid = (Get-NetTCPConnection -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess }
      $workerPid = (Get-Worker | Select-Object -First 1).ProcessId
      Write-Log "using running tunnel (ssh PID $tunnelPid) and worker (PID $workerPid)"
      Save-State $tunnelPid $workerPid
      $stateSaved = $true
    }
  } catch {
    Write-Log "check failed: $($_.Exception.Message)"
  }
  Start-Sleep 20
}
Write-Log 'stop file found: stopping worker and tunnel'
Get-Worker | ForEach-Object { & taskkill /PID $_.ProcessId /T /F | Out-Null }
if ($tunnel -and -not $tunnel.HasExited) { Stop-Process -Id $tunnel.Id -Force }
Remove-Item $stopFile -ErrorAction SilentlyContinue
Write-Log 'keepalive stopped'
$mutex.ReleaseMutex()
