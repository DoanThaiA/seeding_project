# Registers the "LeadscanWorker" scheduled task: runs leadscan-keepalive.ps1 hidden when this Windows user logs on,
# and again every 5 minutes, so the Leadscan tunnel and worker come back after a reboot or if the keepalive itself stops.
# The keepalive allows one copy at a time, so the repetitions do nothing while it is running.
# It runs in the logged-on session, so the fb-web Chrome windows (FB_HEADLESS=false) still show.
#   powershell -ExecutionPolicy Bypass -File scripts\windows\install-leadscan-autostart.ps1           # install / update
#   powershell -ExecutionPolicy Bypass -File scripts\windows\install-leadscan-autostart.ps1 -Remove   # uninstall
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$TaskName = 'LeadscanWorker'

if ($Remove) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Output "Removed scheduled task '$TaskName'."
  return
}

$vbs = Join-Path $PSScriptRoot 'leadscan-keepalive-hidden.vbs'
$root = Split-Path (Split-Path $PSScriptRoot)
$user = "$env:USERDOMAIN\$env:USERNAME"

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$vbs`"" -WorkingDirectory $root
$atLogon = New-ScheduledTaskTrigger -AtLogOn -User $user
$every5 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($atLogon, $every5) -Settings $settings -Principal $principal `
  -Description 'Leadscan tools: SSH tunnel to the VPS database + worker-browser (scripts/windows/leadscan-keepalive.ps1)' -Force | Out-Null
Write-Output "Registered scheduled task '$TaskName' for $user."
