# ApnaShift — flutter run for a REAL phone (auto-fills laptop LAN IP).
# Plain `flutter run` uses the emulator default 10.0.2.2:3000, which a real
# phone cannot reach. This script detects the current Wi-Fi IPv4 and passes
# the correct --dart-define, so the app always finds the local backend.
#
# Port is ALWAYS 3000 (backend PORT=3000) — pehle 3002 wale stale define se
# app connect nahi kar pata tha. IP bhi DHCP se badalta hai, isliye har run
# par fresh detect + backend health preflight hota hai.
#
# Usage: powershell -ExecutionPolicy Bypass -File run-phone.ps1 [-DeviceId <id>]
param([string]$DeviceId = "")
$ErrorActionPreference = 'Stop'
$Port = 3000

$wlan = Get-NetAdapter -ErrorAction SilentlyContinue |
  Where-Object { $_.Status -eq 'Up' -and $_.InterfaceDescription -match 'Wi-Fi|Wireless|802.11' } |
  Select-Object -First 1
if (-not $wlan) { throw 'No active Wi-Fi adapter — LAN IP detect nahi hua (laptop Wi-Fi on karo).' }
$ip = (Get-NetIPAddress -AddressFamily IPv4 -InterfaceIndex $wlan.ifIndex -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -notlike '169.254.*' } | Select-Object -First 1).IPAddress
if (-not $ip) { throw "No usable IPv4 on adapter '$($wlan.Name)'." }

$baseUrl = "http://${ip}:$Port"

# Preflight: backend chal raha hai ya nahi — galat IP/port par pehle hi roko
# (warna phone par stale-IP wala confusing connect error aata hai).
try {
  $health = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 4
  if ($health.StatusCode -ne 200) { throw "HTTP $($health.StatusCode)" }
} catch {
  Write-Host ""
  Write-Host "BACKEND UNREACHABLE at $baseUrl" -ForegroundColor Red
  Write-Host "Pehle backend start karo (doosre terminal):" -ForegroundColor Yellow
  Write-Host "  cd ..\apnashift-backend && npm run dev" -ForegroundColor Yellow
  Write-Host "Firewall check (port $Port allow hona chahiye):" -ForegroundColor Yellow
  Write-Host "  netsh advfirewall firewall show rule name=`"ApnaShift dev (TCP $Port)`"" -ForegroundColor Yellow
  exit 1
}

Write-Output "API_BASE_URL=$baseUrl  (adapter: $($wlan.InterfaceDescription), backend: OK)"
Set-Location $PSScriptRoot
$args = @('run', "--dart-define=API_BASE_URL=$baseUrl")
if ($DeviceId) { $args += @('-d', $DeviceId) }
& flutter @args
