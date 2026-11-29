param(
    [switch]$Rebuild
)

$ErrorActionPreference = "Stop"

$Root = "E:\3200 project\CODE\VIGIL_Final"
$Web = Join-Path $Root "web"
$Gateway = Join-Path $env:USERPROFILE ".vigil-local-tls\gateway.cjs"
$Bridge = Join-Path $Root "tools\Vigil-USB-Bridge.ps1"
$Shadow = Join-Path $env:LOCALAPPDATA "VIGIL\shadow-20261129-010311"

$Host.UI.RawUI.WindowTitle = "VIGIL - Startup"

function Listening {
    param([int]$Port)

    return (@(
        Get-NetTCPConnection -LocalPort $Port `
            -State Listen -ErrorAction SilentlyContinue
    ).Count -gt 0)
}

function Launch {
    param([scriptblock]$Code)

    $Encoded = [Convert]::ToBase64String(
        [Text.Encoding]::Unicode.GetBytes($Code.ToString())
    )

    Start-Process powershell.exe -ArgumentList @(
        "-NoProfile",
        "-NoExit",
        "-ExecutionPolicy", "Bypass",
        "-EncodedCommand", $Encoded
    )
}

Clear-Host

Write-Host "=====================================" -ForegroundColor Green
Write-Host " VIGIL | INTELLIGENT AIR QUALITY"
Write-Host " MASTER STARTUP"
Write-Host "=====================================" -ForegroundColor Green

# 1. Required files and directories

$Required = @(
    "$Web\.env.local",
    "$Web\node_modules\.bin\next.cmd",
    $Shadow,
    $Gateway,
    $Bridge,
    "$env:USERPROFILE\.vigil-local-tls\server.key",
    "$env:USERPROFILE\.vigil-local-tls\server.crt"
)

foreach ($Path in $Required) {
    if (-not (Test-Path -LiteralPath $Path)) {
        throw "Required file or directory missing: $Path"
    }
}

Get-Command node -ErrorAction Stop | Out-Null

Write-Host "[PASS] Required components found" -ForegroundColor Green

# 2. Backend configuration

Set-Location -LiteralPath $Web

$env:VIGIL_LOCAL_PILOT = "1"
$env:VIGIL_LOCAL_AUTO = "1"
$env:VIGIL_LOCAL_MANUAL = "1"
$env:VIGIL_REMOTE_FAN = "1"
$env:VIGIL_SHADOW_DIR = $Shadow
$env:VIGIL_BUILD_DIR = ".next-auto"

if ($Rebuild -and (Listening 3000)) {
    throw "Stop the existing backend before rebuilding."
}

if ($Rebuild -or
    -not (Test-Path "$Web\.next-auto\BUILD_ID")) {

    if (Listening 3000) {
        throw "Cannot rebuild while backend is running."
    }

    Write-Host "[BUILD] Building VIGIL..."

    & "$Web\node_modules\.bin\next.cmd" build

    if ($LASTEXITCODE -ne 0) {
        throw "Backend build failed."
    }
}

# 3. Node.js backend

if (Listening 3000) {
    $Answer = Read-Host "Port 3000 occupied. Reuse existing VIGIL backend? Type YES"

    if ($Answer -cne "YES") {
        throw "Startup cancelled."
    }
}
else {
    Launch {
        $Host.UI.RawUI.WindowTitle = "VIGIL - Backend"

        Set-Location "E:\3200 project\CODE\VIGIL_Final\web"

        .\node_modules\.bin\next.cmd start `
            --hostname 127.0.0.1 --port 3000
    }
}

$Ready = $false

for ($i = 0; $i -lt 30; $i++) {

    try {
        $Response = Invoke-WebRequest `
            "http://127.0.0.1:3000/breathe/local" `
            -UseBasicParsing -TimeoutSec 2

        if ($Response.StatusCode -eq 200) {
            $Ready = $true
            break
        }
    }
    catch {}

    Start-Sleep -Seconds 1
}

if (-not $Ready) {
    throw "Backend did not become ready."
}

Write-Host "[PASS] Backend responding" -ForegroundColor Green

# 4. HTTPS gateway

if (Listening 8443) {
    $Answer = Read-Host "Port 8443 occupied. Reuse existing VIGIL gateway? Type YES"

    if ($Answer -cne "YES") {
        throw "Startup cancelled."
    }
}
else {
    Launch {
        $Host.UI.RawUI.WindowTitle = "VIGIL - HTTPS Gateway"

        node "$env:USERPROFILE\.vigil-local-tls\gateway.cjs"
    }
}

for ($i = 0; $i -lt 15; $i++) {
    if (Listening 8443) {
        break
    }

    Start-Sleep -Seconds 1
}

if (-not (Listening 8443)) {
    throw "HTTPS gateway did not start."
}

Write-Host "[PASS] Gateway listening" -ForegroundColor Green

# 5. USB bridge

$RunningBridge = @(
    Get-CimInstance Win32_Process |
        Where-Object {
            $_.Name -match '^powershell.exe$' -and
            $_.CommandLine -match 'Vigil-USB-Bridge\.ps1' -and
            $_.ProcessId -ne $PID
        }
)

if ($RunningBridge.Count -gt 0) {
    Write-Host "[SKIP] Existing USB bridge detected"
}
elseif ("COM10" -in [IO.Ports.SerialPort]::GetPortNames()) {

    & powershell.exe -NoProfile `
        -ExecutionPolicy Bypass `
        -File "$Bridge" -Port COM10 -Check

    if ($LASTEXITCODE -ne 0) {
        throw "USB bridge preflight failed."
    }

    Start-Process powershell.exe -ArgumentList @(
        "-NoProfile",
        "-NoExit",
        "-ExecutionPolicy", "Bypass",
        "-File", "`"$Bridge`"",
        "-Port", "COM10"
    )

    Write-Host "[START] USB bridge launched"
}
else {
    Write-Host "[WARNING] COM10 unavailable. USB bridge skipped." `
        -ForegroundColor Yellow
}

# 6. Dashboard

Start-Process "http://127.0.0.1:3000/breathe/local"

Write-Host "`n=====================================" -ForegroundColor Green
Write-Host " VIGIL STARTUP SEQUENCE COMPLETE"
Write-Host "=====================================" -ForegroundColor Green

Write-Host "Backend : http://127.0.0.1:3000"
Write-Host "Gateway : Port 8443"
Write-Host "USB     : Check bridge terminal for ONLINE"
Write-Host "Cloud   : https://vigil-iiaq-rosy.vercel.app"
Write-Host "Verify live readings and fan status."