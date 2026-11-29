param(
    [string]$Port = "COM10",
    [int]$Baud = 115200,
    [switch]$Check
)

$ErrorActionPreference = "Stop"

$web = "E:\3200 project\CODE\VIGIL_Final\web"
$url = "http://127.0.0.1:3000/api/ingest"

# Load the existing backend secret without displaying it.
Push-Location $web

try {
    $secret = & node -e "require('@next/env').loadEnvConfig(process.cwd(),false,{info(){},error(){}});process.stdout.write(process.env.VIGIL_DEVICE_SECRET||'')"

    if ($LASTEXITCODE -ne 0 -or
        [string]::IsNullOrWhiteSpace($secret)) {
        throw "Device authentication unavailable."
    }
}
finally {
    Pop-Location
}

if ($Check) {
    Write-Host "[VIGIL-USB] Authentication configured"
    Write-Host "[VIGIL-USB] Port=$Port Baud=$Baud"
    Write-Host "[VIGIL-USB] Backend=$url"

    if ($Port -notin [System.IO.Ports.SerialPort]::GetPortNames()) {
        throw "Serial port not found."
    }

    Write-Host "USB BRIDGE PREFLIGHT PASS" -ForegroundColor Green
    return
}

Add-Type -AssemblyName System.Net.Http

$handler = New-Object System.Net.Http.HttpClientHandler
$handler.UseProxy = $false

$client = New-Object System.Net.Http.HttpClient($handler)
$client.Timeout = [TimeSpan]::FromSeconds(8)

$client.DefaultRequestHeaders.Add(
    "X-Device-Secret", $secret
)

$serial = New-Object System.IO.Ports.SerialPort(
    $Port, $Baud, "None", 8, "One"
)

$serial.DtrEnable = $false
$serial.RtsEnable = $false
$serial.NewLine = "`n"
$serial.WriteTimeout = 3000

$buffer = ""
$discard = $false

try {
    $serial.Open()
    $serial.WriteLine("@VIGIL-USB-READY")
    $heartbeat = [System.Diagnostics.Stopwatch]::StartNew()

    Write-Host "======================================"
    Write-Host " VIGIL USB FALLBACK BRIDGE"
    Write-Host " Port: $Port"
    Write-Host " Baud: $Baud"
    Write-Host " Status: ONLINE"
    Write-Host "======================================"

    while ($true) {

        if ($heartbeat.ElapsedMilliseconds -ge 2000) {
            $serial.WriteLine("@VIGIL-USB-READY")
            $heartbeat.Restart()
        }

        $buffer += $serial.ReadExisting()

        while (($index = $buffer.IndexOf("`n")) -ge 0) {

            $line = $buffer.Substring(0, $index).TrimEnd("`r")
            $buffer = $buffer.Substring($index + 1)

            if ($discard) {
                $discard = $false
                continue
            }

            if (!$line.StartsWith("@VIGIL-DATA ")) {
                Write-Host $line
                continue
            }

            $json = $line.Substring(12)

            if ($json.Length -gt 32768) {
                Write-Warning "[VIGIL-USB] Payload too large"
                continue
            }

            $content = $null
            $response = $null
            $timer = [System.Diagnostics.Stopwatch]::StartNew()

            try {
                $batch = $json | ConvertFrom-Json

                $content = New-Object System.Net.Http.StringContent(
                    $json,
                    [System.Text.Encoding]::UTF8,
                    "application/json"
                )

                $response = $client.PostAsync(
                    $url, $content
                ).GetAwaiter().GetResult()

                $reply = $response.Content.ReadAsStringAsync().
                    GetAwaiter().GetResult()

                if ([int]$response.StatusCode -ne 200) {
                    throw "HTTP $([int]$response.StatusCode)"
                }

                if ($reply.Length -gt 512) {
                    throw "ACK too large"
                }

                $ack = $reply | ConvertFrom-Json
                $expected = $batch.records[-1].seq

                if ($ack.boot_id -cne $batch.boot_id -or
                    $ack.ack_seq -ne $expected) {
                    throw "ACK mismatch"
                }

                $serial.WriteLine("@VIGIL-ACK " + $reply)

                Write-Host (
                    "[VIGIL-USB] HTTP=200" +
                    " Seq=$expected" +
                    " Time=$($timer.ElapsedMilliseconds)ms"
                ) -ForegroundColor Green
            }
            catch {
                Write-Warning (
                    "[VIGIL-USB] Transfer failed: " +
                    $_.Exception.GetType().Name
                )
            }
            finally {
                if ($response) { $response.Dispose() }
                if ($content) { $content.Dispose() }
            }
        }

        if ($buffer.Length -gt 65536) {
            $buffer = ""
            $discard = $true
        }

        Start-Sleep -Milliseconds 10
    }
}
finally {
    if ($serial.IsOpen) { $serial.Close() }
    $serial.Dispose()
    $client.Dispose()
}