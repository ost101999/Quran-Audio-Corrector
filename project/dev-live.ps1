$ErrorActionPreference = 'Stop'
$proj = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $proj

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Write-Host "Preparing Quran Audio Corrector in Live Dev Mode..." -ForegroundColor Cyan

# Close any running installed app or previous dev instance so the single-instance lock and port 5188 are free
Get-Process -Name "المصحح الصوتي", "win-audio-bridge" -ErrorAction SilentlyContinue |
    Stop-Process -Force -ErrorAction SilentlyContinue

Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object {
        ($_.Name -eq 'electron.exe' -and $_.CommandLine -like '*المصحح الصوتي*') -or
        ($_.Name -like 'python*' -and $_.CommandLine -like '*quran-asr-worker*')
    } |
    ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }

$portListeners = Get-NetTCPConnection -LocalPort 5188 -State Listen -ErrorAction SilentlyContinue
foreach ($conn in $portListeners) {
    if ($conn.OwningProcess -gt 4) {
        Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue
    }
}

Start-Sleep -Milliseconds 400

Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Remove-Item Env:VITE_DEV_SERVER_URL -ErrorAction SilentlyContinue

Write-Host "Starting Quran Audio Corrector in Live Dev Mode..." -ForegroundColor Green
& npm.cmd run dev
