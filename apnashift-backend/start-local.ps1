# Start ApnaShift backend fully detached (won't hang opencode/VS Code terminal).
# Usage: powershell -ExecutionPolicy Bypass -File start-local.ps1
# Stop:  powershell -ExecutionPolicy Bypass -File start-local.ps1 -Stop
# Restart: powershell -ExecutionPolicy Bypass -File start-local.ps1 -Restart

param(
    [switch]$Stop,
    [switch]$Restart,
    [int]$Port = 3000
)

$log = Join-Path $env:TEMP 'apnashift-local.log'
$err = Join-Path $env:TEMP 'apnashift-local.err.log'
$here = $PSScriptRoot

# netstat -ano (~50ms) instead of Get-NetTCPConnection (~2000ms on this machine).
function Get-ServerPid {
    $hits = netstat -ano |
        Select-String -Pattern "^\s*TCP\s+\S+:$Port\s+\S+\s+LISTENING\s+(\d+)\s*$"
    if ($hits) { return [int]$hits[0].Matches[0].Groups[1].Value }
    return $null
}

if ($Stop) {
    $pid2 = Get-ServerPid
    if ($pid2) {
        Stop-Process -Id $pid2 -Force -ErrorAction SilentlyContinue
        Write-Host "stopped pid=$pid2"
    } else {
        Write-Host "no server listening on port $Port"
    }
    exit 0
}

$existing = Get-ServerPid
if ($existing) {
    if ($Restart) {
        Stop-Process -Id $existing -Force -ErrorAction SilentlyContinue
        # wait for the port to actually be released
        $deadline = (Get-Date).AddSeconds(5)
        while ((Get-Date) -lt $deadline -and (Get-ServerPid)) {
            Start-Sleep -Milliseconds 100
        }
        Write-Host "stopped pid=$existing"
    } else {
        Write-Host "already running pid=$existing on port $Port"
        exit 0
    }
}

if (Test-Path $log) { Remove-Item $log, $err -Force -ErrorAction SilentlyContinue }

# Win32_Process.Create => NOT a child of this shell => terminal returns instantly.
$startedAt = Get-Date
$cmdLine = "cmd /c node src/server.js > `"$log`" 2> `"$err`""
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine     = $cmdLine
    CurrentDirectory = $here
}

if ($r.ReturnValue -ne 0) {
    Write-Error "failed to start (ReturnValue=$($r.ReturnValue))"
    exit 1
}

Write-Host "started detached pid=$($r.ProcessId)"

# Poll health instead of a fixed sleep: returns as soon as the server answers.
# NOTE: /api/mssql/health is super_admin-only (401 without a token) - always
# poll the PUBLIC /api/health first, then /api/ready (DB reachability).
$deadline = (Get-Date).AddSeconds(15)
$ok = $false
while ((Get-Date) -lt $deadline) {
    try {
        $resp = Invoke-WebRequest -Uri "http://localhost:$Port/api/health" -UseBasicParsing -TimeoutSec 2
        if ($resp.StatusCode -eq 200) {
            $ok = $true
            break
        }
    } catch { }
    Start-Sleep -Milliseconds 200
}

if ($ok) {
    $ms = [int]((Get-Date) - $script:startedAt).TotalMilliseconds
    Write-Host "health: HTTP $($resp.StatusCode) $($resp.Content) (ready in ${ms}ms)"
    # DB check - server already answers, so a slow/failing DB is a warning only.
    try {
        $ready = Invoke-WebRequest -Uri "http://localhost:$Port/api/ready" -UseBasicParsing -TimeoutSec 3
        Write-Host "ready:  HTTP $($ready.StatusCode) $($ready.Content)"
    } catch {
        Write-Warning "ready: /api/ready failed (DB unreachable?) - server is up but DB calls will fail"
    }
} else {
    Write-Warning "server not responding after 15s"
    if (Test-Path $err) { Get-Content $err -Tail 10 }
    exit 1
}
