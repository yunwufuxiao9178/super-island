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
$mutex = New-Object System.Threading.Mutex($false, 'Local\IslandGameWatch')
if (-not $mutex.WaitOne(0)) { exit 0 }

$app    = Split-Path $PSScriptRoot -Parent
$bridge = Join-Path $app '.bridge'
if (-not (Test-Path $bridge)) { New-Item -ItemType Directory -Path $bridge -Force | Out-Null }
$stopFlag  = Join-Path $bridge 'stop.flag'
$statePath = Join-Path $bridge 'game-state.json'
$cfgPath   = Join-Path $bridge 'games.json'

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
        # a real game owns a visible top-level window; helpers usually do not
        if ([int64]$p.MainWindowHandle -eq 0) { continue }
        $path = ''
        try { $path = $p.Path } catch { continue }
        if (-not $path) { continue }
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
    param($Game, [bool]$Running, [bool]$AutoStopped)
    try {
        $o = @{
            ts        = (Get-Date).ToString('o')
            game      = if ($Game) { $Game.name } else { $null }
            gamePath  = if ($Game) { $Game.path } else { $null }
            pid       = if ($Game) { $Game.pid } else { 0 }
            running   = $Running
            autoStopped = $AutoStopped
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
$autoStopped = $false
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

    if ($game -and $running -and -not $autoStopped) {
        Write-Log ("game detected: {0} ({1}) -> closing island" -f $game.name, $game.path)
        try { Stop-Island } catch { Write-Log ('stop failed: ' + $_.Exception.Message) }
        $autoStopped = $true
        Write-State $game $false $true
        Start-Sleep -Seconds 2
        continue
    }

    if (-not $game -and $autoStopped) {
        # hysteresis: make sure the game really closed before relaunching
        Start-Sleep -Seconds 2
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
