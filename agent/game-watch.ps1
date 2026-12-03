# game-watch.ps1
# Game guard for the island: while a game is running the island closes itself
# (frees the GPU/CPU and keeps the game's fullscreen clean), and it comes back
# once the game has exited. Started by the launcher as a sibling of electron;
# keeps running while the island is down.
#
# Detection: a process whose executable lives inside a game install root
# (Steam libraries via libraryfolders.vdf; extra roots from .bridge\games.json),
# sits inside a known game-launcher folder, or matches a known game exe name.
# Users can add their own roots/names in .bridge\games.json:
#   { "roots": ["D:\\Games"], "names": ["MyGame"] }
#
# Must run on Windows PowerShell 5.1, no modules, no admin rights.

param([switch]$Probe)

$ErrorActionPreference = 'Stop'
$mutex = New-Object System.Threading.Mutex($false, 'Local\IslandGameWatchV6')
if (-not $mutex.WaitOne(0)) { exit 0 }

$app    = Split-Path $PSScriptRoot -Parent
$bridge = Join-Path $app '.bridge'
if (-not (Test-Path $bridge)) { New-Item -ItemType Directory -Path $bridge -Force | Out-Null }
$stopFlag  = Join-Path $bridge 'stop.flag'
$statePath = Join-Path $bridge 'game-state.json'
$cfgPath   = Join-Path $bridge 'games.json'
$script:guardMode = 'quit'
function Get-GuardSettings {
    try {
        $j = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $script:guardMode = if ([string]$j.mode -eq 'hide') { 'hide' } else { 'quit' }
        return [pscustomobject]@{ mode=$script:guardMode; fullscreen=[bool]$j.fullscreenHide; restartDelay=[Math]::Max(2,[Math]::Min(60,[int]$j.restartDelay)) }
    } catch { return [pscustomobject]@{ mode='quit'; fullscreen=$false; restartDelay=4 } }
}
$fullscreenCs = @'
using System;
using System.Runtime.InteropServices;
public static class IslandFullscreen {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L,T,R,B; }
  [StructLayout(LayoutKind.Sequential)] public struct MONITORINFO { public int Size; public RECT Monitor; public RECT Work; public uint Flags; }
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h,uint f);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr h, ref MONITORINFO i);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);
  public static string Active() {
    try { var h=GetForegroundWindow();RECT r;if(!GetWindowRect(h,out r))return "";var m=MonitorFromWindow(h,2);var i=new MONITORINFO();i.Size=Marshal.SizeOf(typeof(MONITORINFO));if(!GetMonitorInfo(m,ref i))return "";if(r.L>i.Monitor.L+4||r.T>i.Monitor.T+4||r.R<i.Monitor.R-4||r.B<i.Monitor.B-4)return "";uint id;GetWindowThreadProcessId(h,out id);var p=System.Diagnostics.Process.GetProcessById((int)id);if(p.ProcessName=="explorer"||p.ProcessName=="electron")return "";return p.ProcessName; } catch { return ""; }
  }
}
'@
try { Add-Type -TypeDefinition $fullscreenCs -Language CSharp -ErrorAction Stop } catch { }

function Write-Log {
    param([string]$Message)
    [Console]::Error.WriteLine('[game] ' + ([regex]::Replace($Message, "[\r\n]+", ' ')))
}

$script:rootsCache = $null
$script:rootsCfgStamp = ''
$script:configError = ''
$script:lastPollError = ''
function Get-GameRoots {
    $cfgStamp = ''
    try { if (Test-Path -LiteralPath $cfgPath) { $cfgStamp = [string](Get-Item -LiteralPath $cfgPath).LastWriteTimeUtc.Ticks } } catch { }
    # 自动扫描结果也参与缓存键，扫描完成后立刻生效
    $autoPath = Join-Path $bridge 'games-auto.json'
    try { if (Test-Path -LiteralPath $autoPath) { $cfgStamp += '|' + [string](Get-Item -LiteralPath $autoPath).LastWriteTimeUtc.Ticks } } catch { }
    if ($script:rootsCache -and $cfgStamp -eq $script:rootsCfgStamp) { return $script:rootsCache }
    $script:rootsCfgStamp = $cfgStamp
    $script:configError = ''
    $script:extraNames = @()
    $roots = New-Object System.Collections.Generic.List[string]
    $steam = $null
    try { $steam = (Get-ItemProperty -Path 'HKCU:\Software\Valve\Steam' -Name SteamPath -ErrorAction Stop).SteamPath } catch { }
    $libs = New-Object System.Collections.Generic.List[string]
    if ($steam) { $libs.Add($steam) }
    if ($steam) {
        $vdf = Join-Path $steam 'steamapps\libraryfolders.vdf'
        if (Test-Path -LiteralPath $vdf) {
            try {
                foreach ($line in (Get-Content -LiteralPath $vdf -Encoding UTF8)) {
                    if ($line -match '"path"\s+"([^"]+)"') { $libs.Add(($Matches[1] -replace '\\\\', '\')) }
                }
            } catch { }
        }
    }
    foreach ($lib in $libs) {
        $common = Join-Path $lib 'steamapps\common'
        if (Test-Path -LiteralPath $common) { $roots.Add($common) }
    }
    # Extra roots come from .bridge\games.json (see README); the common launchers
    # below are matched by folder-name markers in Find-RunningGame.
    if (Test-Path -LiteralPath $cfgPath) {
        try {
            $j = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($r in @($j.roots)) { if ($r) { $roots.Add([string]$r) } }
            $script:extraNames = @($j.names | Where-Object { $_ } | ForEach-Object { [string]$_ })
        } catch { $script:configError = 'games.json 格式错误，额外游戏规则未加载' }
    }
    # 自动扫描结果（安装器/侧车扫描写入）：目录 + 可执行名都并入规则
    if (Test-Path -LiteralPath $autoPath) {
        try {
            $aj = Get-Content -LiteralPath $autoPath -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($r in @($aj.roots)) { if ($r) { $roots.Add([string]$r) } }
            $autoNames = @($aj.names | Where-Object { $_ } | ForEach-Object { [string]$_ })
            if ($autoNames.Count) { $script:extraNames = @($script:extraNames + $autoNames | Select-Object -Unique) }
        } catch { }
    }
    $script:rootsCache = @($roots | Select-Object -Unique)
    return $script:rootsCache
}

$gameMarkers = @(
    '\steamapps\common\', '\epic games\', '\gog games\', '\xboxgames\',
    '\riot games\', '\battle.net\', '\ubisoft\', '\hoyoplay\',
    '\mihoyo launcher\', '\wuthering waves\', '\zenlesszonezero\', '\star rail\'
)
$script:extraNames = @()
$exeNames = @(
    'YuanShen', 'GenshinImpact', 'StarRail', 'ZenlessZoneZero',
    'Wuthering Waves', 'cs2', 'dota2', 'NARAKA', 'BeamNG.drive',
    'BlackMythWukong', 'A Dance of Fire and Ice', 'How to Fish',
    'GTA5', 'RDR2', 'ForzaHorizon5', 'ELDENRING', 'Cyberpunk2077',
    'Deep Rock Galactic', 'VALORANT', 'League of Legends'
)
# Anti-cheat / webview / updater helpers live inside game folders but are not games.
$helperRegex = '^(msedgewebview2|msedge|chrome|crashpad_handler|unitycrashhandler\w*|easyanticheat\w*|battleye\w*|gameoverlayui|steamerrorreporter|dxsetup|vcredist\w*|uninst\w*|launcher|crashreport\w*)$'
$ignoreExe = @('steam', 'steamwebhelper', 'steamservice', 'launcher', 'HoYoPlay', 'uninst', 'ClearThirdParty', 'upload_crash', 'CrashReport', 'steamerrorreporter')

function Find-RunningGame {
    $roots = Get-GameRoots
    $names = $exeNames + $script:extraNames
    $procs = @(Get-Process -ErrorAction SilentlyContinue)
    $script:lastScan = [pscustomobject]@{ procs = $procs.Count; roots = $roots.Count; sample = @() }
    foreach ($p in $procs) {
        if ($ignoreExe -contains $p.ProcessName) { continue }
        if ($p.ProcessName -match $helperRegex) { continue }
        # 有窗口的游戏优先；但不少游戏（独占全屏 / 反作弊子进程）MainWindowHandle 会是 0，
        # 这种情况按"已知 exe 名"兜底，避免整场游戏都检测不到。
        $hasWindow = ([int64]$p.MainWindowHandle -ne 0)
        $path = ''
        try { $path = $p.Path } catch { }
        if (-not $path) {
            if ($names -contains $p.ProcessName) { return [pscustomobject]@{ pid = $p.Id; name = $p.ProcessName; path = '' } }
            continue
        }
        if (-not $hasWindow -and -not ($names -contains [System.IO.Path]::GetFileNameWithoutExtension($path))) { continue }
        if ($script:lastScan.sample.Count -lt 40) { $script:lastScan.sample += ($p.ProcessName + '=' + $path) }
        foreach ($r in $roots) {
            if ($path.StartsWith($r, [StringComparison]::OrdinalIgnoreCase)) {
                return [pscustomobject]@{ pid = $p.Id; name = $p.ProcessName; path = $path }
            }
        }
        $lower = $path.ToLowerInvariant()
        foreach ($mk in $gameMarkers) { if ($lower.Contains($mk)) { return [pscustomobject]@{ pid = $p.Id; name = $p.ProcessName; path = $path } } }
        $base = [System.IO.Path]::GetFileNameWithoutExtension($path)
        if ($names -contains $base) {
            return [pscustomobject]@{ pid = $p.Id; name = $p.ProcessName; path = $path }
        }
    }
    return $null
}

function Test-IslandRunning {
    $e = @(Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like ("*" + $app + "*--no-sandbox*") })
    return ($e.Count -gt 0)
}

function Stop-Island {
    try { Set-Content -LiteralPath $stopFlag -Value '1' -Encoding ASCII } catch { }
    $procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $_.CommandLine -and (
            $_.CommandLine -like ("*" + $app + '\runtime-electron\electron.exe*') -or
            $_.CommandLine -like ("*" + $app + '\agent\media.ps1*') -or
            $_.CommandLine -like ("*" + $app + '\agent\display.ps1*') -or
            $_.CommandLine -like ("*" + $app + '\agent\wechat.ps1*') -or
            $_.CommandLine -like ("*" + $app + '\agent\notif.cjs*') -or
            ($_.Name -eq 'island-art.exe' -and $_.ExecutablePath -eq (Join-Path $app 'agent\art\dist\island-art.exe'))
        )
    })
    foreach ($p in $procs) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop } catch { } }
    Remove-Item (Join-Path $bridge 'island.lock') -Force -ErrorAction SilentlyContinue
}

function Start-Island {
    $vbs = Join-Path $app '启动灵动岛.vbs'
    if (Test-Path -LiteralPath $vbs) { Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + $vbs + '"') -WindowStyle Hidden }
}

function Write-State {
    param($Game, [bool]$Running, [bool]$AutoStopped, [bool]$AutoHidden = $false, [string]$FullscreenApp = '')
    try {
        $o = @{
            ts        = (Get-Date).ToString('o')
            game      = if ($Game) { $Game.name } else { $null }
            gamePath  = if ($Game) { $Game.path } else { $null }
            pid       = if ($Game) { $Game.pid } else { 0 }
            running   = $Running
            autoStopped = $AutoStopped
            autoHidden = $AutoHidden
            mode      = $script:guardMode
            fullscreenApp = $FullscreenApp
            trigger   = if ($Game) { $Game.name + ' · ' + $Game.path } elseif ($AutoHidden -and $FullscreenApp) { '全屏窗口 · ' + $FullscreenApp } else { $null }
            roots     = @(Get-GameRoots).Count
            error     = if ($script:configError) { $script:configError } elseif ($script:lastPollError) { $script:lastPollError } else { $null }
            scanProcs = if ($script:lastScan) { $script:lastScan.procs } else { 0 }
            cand      = if ($script:lastScan) { (@($script:lastScan.sample | Where-Object { $_ -match 'miHoYo|steamapps|Wuthering|Steam' }) -join ' | ') } else { '' }
        }
        [System.IO.File]::WriteAllText($statePath, ($o | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))
    } catch { }
}

if ($Probe) {
    $g = Find-RunningGame
    $st = [pscustomobject]@{
        game    = if ($g) { $g.name } else { $null }
        path    = if ($g) { $g.path } else { $null }
        island  = Test-IslandRunning
        roots   = @(Get-GameRoots)
        extras  = @($script:extraNames)
    }
    $st | ConvertTo-Json -Depth 5
    exit 0
}

Write-Log ('start roots=' + (@(Get-GameRoots).Count))
# 首次启动 / 扫描结果超过 7 天：后台自动扫描一次（不阻塞游戏守卫）
try {
    $autoFile = Join-Path $bridge 'games-auto.json'
    $stale = $true
    if (Test-Path -LiteralPath $autoFile) {
        $age = ((Get-Date) - (Get-Item -LiteralPath $autoFile).LastWriteTime).TotalDays
        if ($age -lt 7) { $stale = $false }
    }
    if ($stale) {
        Write-Log 'auto scan: no games-auto.json or older than 7 days'
        Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File',(Join-Path $app 'agent\game-scan.ps1')) -WindowStyle Hidden
    }
} catch { }
$autoStopped = $false
$autoHidden = $false
$idleSince = Get-Date

while ($true) {
    # island was closed on purpose (menu/HUD stop) and not by us: leave
    if ((Test-Path -LiteralPath $stopFlag) -and -not $autoStopped) { break }

    $game = $null
    $running = $false
    try {
        $game = Find-RunningGame
        $running = Test-IslandRunning
        $script:lastPollError = ''
    } catch {
        $script:lastPollError = '游戏扫描失败：' + $_.Exception.Message
        Write-Log ('poll failed: ' + $_.Exception.Message)
    }

    $guard = Get-GuardSettings
    $fullscreenApp = ''
    if ($guard.fullscreen -and -not $game) { $fullscreenApp = [IslandFullscreen]::Active() }
    $hideOnly = ($guard.mode -eq 'hide') -or (-not $game -and $fullscreenApp)
    if ($hideOnly) {
        if (($game -or $fullscreenApp) -and $running) { $autoHidden = $true }
        elseif (-not $game -and -not $fullscreenApp) {
            if ($autoHidden) { Start-Sleep -Seconds $guard.restartDelay }
            $autoHidden = $false
        }
        Write-State $game $running $false $autoHidden $fullscreenApp
        Start-Sleep -Seconds 2
        continue
    }

    if ($game -and $running -and -not $autoStopped) {
        Write-Log ("game detected: {0} ({1}) -> closing island" -f $game.name, $game.path)
        try { Stop-Island } catch { Write-Log ('stop failed: ' + $_.Exception.Message) }
        $autoStopped = $true
        $autoHidden = $false
        Write-State $game $false $true
        Start-Sleep -Seconds 2
        continue
    }

    if (-not $game -and $autoStopped) {
        # hysteresis: make sure the game really closed before relaunching
        Start-Sleep -Seconds $guard.restartDelay
        $game2 = $null
        try { $game2 = Find-RunningGame } catch { }
        if (-not $game2) {
            Write-Log 'game closed -> restarting island'
            try { Start-Island } catch { Write-Log ('restart failed: ' + $_.Exception.Message) }
            $autoStopped = $false
            Write-State $null $false $false
            Start-Sleep -Seconds 5
            continue
        }
        $game = $game2
    }

    Write-State $game $running $autoStopped
    Start-Sleep -Seconds 2
}

Write-Log 'exit'
exit 0
