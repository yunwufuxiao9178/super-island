# launch.ps1 -- start Super Island.
# Starts the PowerShell sidecars as siblings of electron (electron's own child
# processes cannot enumerate system processes), then starts electron itself.
# ASCII only on purpose: Windows PowerShell 5.1 misreads non-BOM UTF-8 scripts.
$ErrorActionPreference = 'Stop'
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

$app = $PSScriptRoot
$bridge = Join-Path $app '.bridge'
if (-not (Test-Path $bridge)) { New-Item -ItemType Directory -Path $bridge -Force | Out-Null }

# already running: do nothing (double-clicking twice must not restart the sidecars
# or take down a running island).
$lockPath = Join-Path $bridge 'island.lock'
if (Test-Path $lockPath) {
    $runningPid = 0
    try { $runningPid = [int](Get-Content -LiteralPath $lockPath -Raw) } catch { }
    if ($runningPid -gt 0 -and (Get-Process -Id $runningPid -ErrorAction SilentlyContinue)) { exit 0 }
}

$stop = Join-Path $bridge 'stop.flag'
if (Test-Path $stop) { Remove-Item $stop -Force }
foreach ($f in 'media.jsonl', 'display.jsonl', 'wechat.jsonl', 'wechat-cmd.json', 'game-state.json', 'cmd.json', 'display-cmd.json') {
    $p = Join-Path $bridge $f
    if (Test-Path $p) { Remove-Item $p -Force -ErrorAction SilentlyContinue }
}

# stop leftovers from a previous run: they hold single-instance mutexes and would
# make the new sidecars exit immediately.
$stale = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match 'agent\\(media|display|watch-music|wechat|game-watch)\.ps1' }
foreach ($p in $stale) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch { } }
$staleNode = Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match 'notif\.cjs' }
foreach ($p in $staleNode) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch { } }
$artExe = Join-Path $app 'agent\art\dist\island-art.exe'
$staleArt = Get-CimInstance Win32_Process -Filter "Name='island-art.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -eq $artExe }
foreach ($p in $staleArt) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch { } }

$psArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File')
Start-Process -FilePath 'powershell.exe' -ArgumentList ($psArgs + @((Join-Path $app 'agent\media.ps1'))) -WindowStyle Hidden
Start-Process -FilePath 'powershell.exe' -ArgumentList ($psArgs + @((Join-Path $app 'agent\display.ps1'))) -WindowStyle Hidden
Start-Process -FilePath 'powershell.exe' -ArgumentList ($psArgs + @((Join-Path $app 'agent\wechat.ps1'))) -WindowStyle Hidden
Start-Process -FilePath 'powershell.exe' -ArgumentList ($psArgs + @((Join-Path $app 'agent\game-watch.ps1'))) -WindowStyle Hidden

$artExe = Join-Path $app 'agent\art\dist\island-art.exe'
if (Test-Path $artExe) {
    # Start via CreateProcess (UseShellExecute = false): Start-Process goes through the
    # shell, and on machines with a security suite that path can be silently cancelled
    # for unsigned helpers, which used to abort the whole launcher.
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $artExe
        $psi.Arguments = '"' + (Join-Path $app '.bridge') + '"'
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.WorkingDirectory = $app
        [void][System.Diagnostics.Process]::Start($psi)
    } catch { }
}

$exe = Join-Path $app 'runtime-electron\electron.exe'
$userData = '--user-data-dir=' + (Join-Path $app '.userdata')
Start-Process -FilePath $exe -ArgumentList @(('"' + $app + '"'), '--no-sandbox', ('"' + $userData + '"')) -WorkingDirectory $app
