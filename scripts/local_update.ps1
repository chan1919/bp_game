# Local updater for the basis site.
# Pulls latest, runs pipeline.py + spot.py, commits data/ only when a new
# trading day is available, then pushes to origin/main.
# Registered by scripts/install_local_task.ps1.

$ErrorActionPreference = "Continue"
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

$logDir = Join-Path $env:LOCALAPPDATA "bp-updater\logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir ("update-{0}.log" -f (Get-Date -Format "yyyy-MM-dd"))

$python = "C:\veighna_studio\python.exe"
$git = "C:\Program Files\Git\cmd\git.exe"
if (-not (Test-Path $python)) { $python = (Get-Command python).Source }
if (-not (Test-Path $git)) { $git = (Get-Command git).Source }

$env:PYTHONIOENCODING = "utf-8"
$env:GIT_SSH_COMMAND = "ssh -o BatchMode=yes -o ConnectTimeout=10"

function Log([string]$msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $msg
    Add-Content -LiteralPath $log -Value $line -Encoding UTF8
    Write-Host $line
}

function Invoke-Logged([string]$exe, [string[]]$arguments, [string]$label) {
    Log "== $label =="
    $out = & $exe @arguments 2>&1
    $code = $LASTEXITCODE
    if ($out) {
        $out | ForEach-Object { Add-Content -LiteralPath $log -Value $_ -Encoding UTF8 }
    }
    Log "$label exit=$code"
    return $code
}

function Get-IndexField([string]$name) {
    $v = & $python -c "import json;d=json.load(open('data/index.json',encoding='utf-8'));print(d['$name'])"
    if ($LASTEXITCODE -ne 0) { return "" }
    return (($v | Select-Object -Last 1).ToString()).Trim()
}

Log "---- local update start ----"

# Only run after the afternoon close. A missed trigger caught up in the
# morning must not update data.
$now = Get-Date
if ($now.TimeOfDay -lt (New-TimeSpan -Hours 15 -Minutes 5)) {
    Log "before 15:05, skip (now $($now.ToString('HH:mm')))"
    exit 0
}

# Keep the last 60 days of logs.
Get-ChildItem $logDir -Filter "update-*.log" -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-60) } |
    Remove-Item -Force -ErrorAction SilentlyContinue

# Recover from an interrupted rebase left by an earlier failed push.
if ((Test-Path (Join-Path $repo ".git\rebase-merge")) -or (Test-Path (Join-Path $repo ".git\rebase-apply"))) {
    Invoke-Logged $git @("rebase", "--abort") "git rebase abort" | Out-Null
}

$code = Invoke-Logged $git @("pull", "--rebase", "--autostash", "origin", "main") "git pull"
if ($code -ne 0) {
    Log "pull failed, stop"
    exit 1
}

$beforeLatest = Get-IndexField "latest_trade_date"
$beforeUpdate = Get-IndexField "update_time"
Log "before: latest=$beforeLatest update=$beforeUpdate"

$code = Invoke-Logged $python @("pipeline.py") "pipeline"
if ($code -ne 0) {
    Log "pipeline failed, stop"
    exit 1
}

$afterLatest = Get-IndexField "latest_trade_date"
$afterUpdate = Get-IndexField "update_time"
Log "after: latest=$afterLatest update=$afterUpdate"

# Holiday guard: no new trading day and the previous data was already final.
$finalBefore = $false
if ($beforeLatest -and $beforeUpdate) {
    $finalBefore = [string]::CompareOrdinal($beforeUpdate, "$beforeLatest 17:30") -ge 0
}
if ($afterLatest -eq $beforeLatest -and $finalBefore) {
    Invoke-Logged $git @("checkout", "--", "data/") "git restore data" | Out-Null
    Log "no new trading day (holiday or source not ready), skip"
    exit 0
}

$code = Invoke-Logged $python @("spot.py") "spot"
if ($code -ne 0) {
    Log "spot failed, continue with futures data"
}

$code = Invoke-Logged $python @("-c", "import json,glob; [json.load(open(f,encoding='utf-8')) for f in glob.glob('data/*.json')]; print('json ok')") "validate"
if ($code -ne 0) {
    Log "json validation failed, stop"
    exit 1
}

Invoke-Logged $git @("add", "data/") "git add" | Out-Null
& $git diff --cached --quiet 2>&1 | Out-Null
if ($LASTEXITCODE -eq 0) {
    Log "no data changes, stop"
    exit 0
}

$msg = "chore: daily basis update $afterLatest"
$code = Invoke-Logged $git @("commit", "-m", $msg) "git commit"
if ($code -ne 0) {
    Log "commit failed, stop"
    exit 1
}

$pushed = $false
for ($i = 1; $i -le 3; $i++) {
    $code = Invoke-Logged $git @("pull", "--rebase", "--autostash", "origin", "main") "git pull before push $i"
    if ($code -ne 0) {
        Invoke-Logged $git @("rebase", "--abort") "git rebase abort" | Out-Null
        Log "rebase failed on push attempt $i"
        break
    }
    $code = Invoke-Logged $git @("push", "origin", "main") "git push attempt $i"
    if ($code -eq 0) {
        $pushed = $true
        break
    }
    Start-Sleep -Seconds 10
}

if ($pushed) {
    Log "pushed $afterLatest data"
    Log "---- local update done ----"
    exit 0
}

Log "push failed"
Log "---- local update failed ----"
exit 1
