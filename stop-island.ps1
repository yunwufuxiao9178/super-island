# 停止灵动岛：只杀本目录的 electron 和两个侧车，不碰其它 Electron 程序
$ErrorActionPreference = 'SilentlyContinue'
$app = $PSScriptRoot
$bridge = Join-Path $app '.bridge'
if (-not (Test-Path $bridge)) { New-Item -ItemType Directory -Path $bridge -Force | Out-Null }
try { Set-Content -LiteralPath (Join-Path $bridge 'stop.flag') -Value '1' -Encoding ASCII } catch { }

$killed = 0
$procs = Get-CimInstance Win32_Process | Where-Object {
    $_.CommandLine -and (
        $_.CommandLine -like "*$app\runtime-electron\electron.exe*" -or
        $_.CommandLine -like "*$app\agent\media.ps1*" -or
        $_.CommandLine -like "*$app\agent\display.ps1*" -or
        $_.CommandLine -like "*$app\agent\system.ps1*" -or
        $_.CommandLine -like "*$app\agent\notif.cjs*" -or $_.CommandLine -like "*$app\agent\wechat.ps1*" -or $_.CommandLine -like "*$app\agent\game-watch.ps1*" -or
        ($_.Name -eq 'island-art.exe' -and $_.ExecutablePath -eq (Join-Path $app 'agent\art\dist\island-art.exe'))
    )
}
foreach ($p in $procs) {
    try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; $killed++ } catch { }
}
Remove-Item (Join-Path $bridge 'island.lock') -Force -ErrorAction SilentlyContinue
Write-Host "灵动岛已关闭（结束 $killed 个进程）"
