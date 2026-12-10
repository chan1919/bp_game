# Register (or refresh) the local Windows scheduled task.
# Run once from the repo root:
#   powershell -ExecutionPolicy Bypass -File scripts\install_local_task.ps1
# The task runs as the current user and only while the user is logged on.

$ErrorActionPreference = "Stop"

$repo = Split-Path -Parent $PSScriptRoot
$worker = Join-Path $PSScriptRoot "local_update.ps1"
$ps = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$taskName = "BP Daily Basis Update"

$action = New-ScheduledTaskAction -Execute $ps `
    -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$worker`"" `
    -WorkingDirectory $repo

$days = @("Monday", "Tuesday", "Wednesday", "Thursday", "Friday")
$triggers = @(
    (New-ScheduledTaskTrigger -Weekly -DaysOfWeek $days -At 15:05),
    (New-ScheduledTaskTrigger -Weekly -DaysOfWeek $days -At 15:35),
    (New-ScheduledTaskTrigger -Weekly -DaysOfWeek $days -At 17:45)
)

# Do not use -StartWhenAvailable: a missed 17:45 run must not be caught up
# the next morning. The worker also has its own 15:05 guard.
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 30) `
    -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $triggers `
    -Settings $settings -Force `
    -Description "Run the BP basis pipeline after the market close and push data/ to GitHub." | Out-Null

$info = Get-ScheduledTaskInfo -TaskName $taskName
Write-Host "Registered: $taskName"
Write-Host "Next run:   $($info.NextRunTime)"
Write-Host "Logs:       $env:LOCALAPPDATA\bp-updater\logs"
