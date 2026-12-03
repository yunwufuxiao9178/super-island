# launch.ps1 -- start or repair Super Island V6. Windows PowerShell 5.1.
param([switch]$Repair)
$ErrorActionPreference = 'Stop'
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
$app = $PSScriptRoot
$bridge = Join-Path $app '.bridge'
if (-not (Test-Path $bridge)) { New-Item -ItemType Directory -Path $bridge -Force | Out-Null }
$lockPath = Join-Path $bridge 'island.lock'
if (Test-Path $lockPath) {
    $runningPid = 0
    try { $runningPid = [int](Get-Content -LiteralPath $lockPath -Raw) } catch { }
    if ($runningPid -gt 0 -and (Get-Process -Id $runningPid -ErrorAction SilentlyContinue) -and -not $Repair) { exit 0 }
}
if (-not $Repair) {
    $stop = Join-Path $bridge 'stop.flag'
    if (Test-Path $stop) { Remove-Item $stop -Force }
    foreach ($f in 'media.jsonl','display.jsonl','wechat.jsonl','system.jsonl','notif.jsonl','wechat-cmd.json','system-cmd.json','game-state.json','cmd.json','display-cmd.json') {
        $p = Join-Path $bridge $f
        if (Test-Path $p) { Remove-Item $p -Force -ErrorAction SilentlyContinue }
    }
    $stale = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*$app*agent*" -and $_.CommandLine -match '(media|display|watch-music|wechat|game-watch|system)\.ps1' }
    foreach ($p in $stale) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch { } }
    $staleNode = Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*$app*notif.cjs*" }
    foreach ($p in $staleNode) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch { } }
    $artExe = Join-Path $app 'agent\art\dist\island-art.exe'
    $staleArt = Get-CimInstance Win32_Process -Filter "Name='island-art.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath -eq $artExe }
    foreach ($p in $staleArt) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch { } }
}
function Test-Agent([string]$name) {
    if ($name.EndsWith('.ps1')) {
        $scriptPath = Join-Path $app ('agent\' + $name)
        $p = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -like ('*-File*' + $scriptPath + '*') })
        return $p.Count -gt 0
    }
    if ($name -eq 'notif.cjs') {
        $p = @(Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -like ('*' + $app + '\agent\notif.cjs*') })
        return $p.Count -gt 0
    }
    if ($name -eq 'island-art.exe') {
        $p = @(Get-CimInstance Win32_Process -Filter "Name='island-art.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -eq (Join-Path $app 'agent\art\dist\island-art.exe') })
        return $p.Count -gt 0
    }
    return $false
}
function Start-Agent([string]$name) {
    if ($Repair -and (Test-Agent $name)) { return }
    $psArgs = @('-NoProfile','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File')
    Start-Process -FilePath 'powershell.exe' -ArgumentList ($psArgs + @((Join-Path $app ('agent\' + $name)))) -WindowStyle Hidden
}
Start-Agent 'media.ps1'
Start-Agent 'display.ps1'
Start-Agent 'wechat.ps1'
Start-Agent 'game-watch.ps1'
Start-Agent 'system.ps1'
if (-not $Repair -or -not (Test-Agent 'notif.cjs')) {
    try {
        $env:ELECTRON_RUN_AS_NODE = '1'
        Start-Process -FilePath (Join-Path $app 'runtime-electron\electron.exe') -ArgumentList @(('"' + (Join-Path $app 'agent\notif.cjs') + '"')) -WorkingDirectory $app -WindowStyle Hidden
    } finally { Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
}
$artExe = Join-Path $app 'agent\art\dist\island-art.exe'
if ((Test-Path $artExe) -and (-not $Repair -or -not (Test-Agent 'island-art.exe'))) {
    Start-Process -FilePath $artExe -ArgumentList ('"' + $bridge + '"') -WindowStyle Hidden
}
if ($Repair) { exit 0 }
$exe = Join-Path $app 'runtime-electron\electron.exe'
$userData = '--user-data-dir=' + (Join-Path $app '.userdata')
Start-Process -FilePath $exe -ArgumentList @(('"' + $app + '"'),'--no-sandbox',('"' + $userData + '"')) -WorkingDirectory $app
