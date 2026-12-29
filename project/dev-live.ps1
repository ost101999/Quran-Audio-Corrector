$ErrorActionPreference = 'Stop'

# Auto-minimize the dev console window immediately so it stays out of the way in the taskbar
try {
    Add-Type -Name WinConsoleMin -Namespace DevLive -MemberDefinition @'
        [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
'@ -ErrorAction SilentlyContinue
    $hWnd = [DevLive.WinConsoleMin]::GetConsoleWindow()
    if ($hWnd -ne [IntPtr]::Zero) {
        [void][DevLive.WinConsoleMin]::ShowWindow($hWnd, 6)
    }
} catch {}

$proj = Split-Path -Parent $MyInvocation.MyCommand.Path
$appRoot = Split-Path -Parent $proj
$installDir = Join-Path $env:LOCALAPPDATA "Programs\quran-audio-corrector"
Set-Location -LiteralPath $proj

Write-Host "Preparing Quran Audio Corrector in Live Dev Mode..." -ForegroundColor Cyan

# Close any running installed app or previous dev instance so the single-instance lock and port 5188 are free
try {
    Get-Process -Name "win-audio-bridge" -ErrorAction SilentlyContinue |
        Stop-Process -Force -ErrorAction SilentlyContinue
} catch {}

try {
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object {
            ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($installDir, [System.StringComparison]::OrdinalIgnoreCase)) -or
            ($_.Name -eq 'electron.exe' -and $_.CommandLine -and $_.CommandLine.IndexOf($proj, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) -or
            ($_.Name -like 'python*' -and $_.CommandLine -like '*quran-asr-worker*')
        } |
        ForEach-Object {
            try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
        }
} catch {}

try {
    $portListeners = Get-NetTCPConnection -LocalPort 5188 -State Listen -ErrorAction SilentlyContinue
    foreach ($conn in $portListeners) {
        if ($conn.OwningProcess -gt 4) {
            try { Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue } catch {}
        }
    }
} catch {}

Start-Sleep -Milliseconds 400

Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Remove-Item Env:VITE_DEV_SERVER_URL -ErrorAction SilentlyContinue

Write-Host "Starting Quran Audio Corrector in Live Dev Mode..." -ForegroundColor Green
& npm.cmd run dev