# game-scan.ps1 -- 自动扫描本机已安装的游戏，结果写到 .bridge\games-auto.json
# 只读注册表/清单文件和目录，不启动任何游戏，不需要管理员权限。
# 由安装器、游戏侧车启动时和"游戏模式"卡里的"自动扫描"调用。
param([string]$BridgeDir = '')

$ErrorActionPreference = 'SilentlyContinue'

$app = Split-Path $PSScriptRoot -Parent
if (-not $BridgeDir) { $BridgeDir = Join-Path $app '.bridge' }
if (-not (Test-Path -LiteralPath $BridgeDir)) { New-Item -ItemType Directory -Path $BridgeDir -Force | Out-Null }

$roots = New-Object System.Collections.Generic.List[string]
$names = New-Object System.Collections.Generic.List[string]
$stats = @{}
$helper = '^(unins|uninstall|uninst|setup|update|updater|crash|crashreport|unitycrashhandler|easyanticheat|battleye|vcredist|dxsetup|dxwebsetup|dotnet|directx|report|launcher|galaxyclient|epicwebhelper|steamwebhelper|steamerrorreporter|overlay|touchup|vc_redist)'

function Add-Root {
    param([string]$Path, [string]$Source)
    if (-not $Path) { return }
    $p = ([string]$Path).Trim().TrimEnd('\')
    if ($p.Length -lt 4) { return }
    if ($p -match '^[A-Za-z]:$') { return }
    if (-not (Test-Path -LiteralPath $p)) { return }
    foreach ($r in $roots) { if ($r -ieq $p) { return } }
    $roots.Add($p)
    if (-not $stats.ContainsKey($Source)) { $stats[$Source] = 0 }
    $stats[$Source] = $stats[$Source] + 1
}

# ---------- Steam ----------
try {
    $steam = (Get-ItemProperty -Path 'HKCU:\Software\Valve\Steam' -Name SteamPath -ErrorAction Stop).SteamPath
    if ($steam) {
        $libs = New-Object System.Collections.Generic.List[string]
        $libs.Add($steam)
        $vdf = Join-Path $steam 'steamapps\libraryfolders.vdf'
        if (Test-Path -LiteralPath $vdf) {
            foreach ($line in (Get-Content -LiteralPath $vdf -Encoding UTF8)) {
                if ($line -match '"path"\s+"([^"]+)"') { $libs.Add(($Matches[1] -replace '\\\\', '\')) }
            }
        }
        foreach ($lib in $libs) {
            $common = Join-Path $lib 'steamapps\common'
            if (Test-Path -LiteralPath $common) { Add-Root $common 'steam' }
        }
    }
} catch { }

# ---------- Epic ----------
try {
    $epicDat = Join-Path $env:ProgramData 'Epic\UnrealEngineLauncher\LauncherInstalled.dat'
    if (Test-Path -LiteralPath $epicDat) {
        $j = Get-Content -LiteralPath $epicDat -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($i in @($j.InstallationList)) { if ($i.InstallLocation) { Add-Root $i.InstallLocation 'epic' } }
    }
} catch { }

# ---------- GOG / Ubisoft / EA / Battle.net（注册表） ----------
try {
    Get-ChildItem 'HKLM:\SOFTWARE\WOW6432Node\GOG.com\Games' -ErrorAction SilentlyContinue | ForEach-Object {
        $p = (Get-ItemProperty $_.PSPath -Name path).path
        if ($p) { Add-Root (Split-Path $p -Parent) 'gog' }
    }
} catch { }
try {
    Get-ChildItem 'HKLM:\SOFTWARE\WOW6432Node\Ubisoft\Launcher\Installs' -ErrorAction SilentlyContinue | ForEach-Object {
        $p = (Get-ItemProperty $_.PSPath -Name InstallDir).InstallDir
        if ($p) { Add-Root $p 'ubisoft' }
    }
} catch { }
try {
    Get-ChildItem 'HKLM:\SOFTWARE\WOW6432Node\Electronic Arts' -ErrorAction SilentlyContinue | ForEach-Object {
        $p = (Get-ItemProperty $_.PSPath -Name 'Install Dir').'Install Dir'
        if ($p) { Add-Root $p 'ea' }
    }
} catch { }
try {
    Get-ChildItem 'HKLM:\SOFTWARE\WOW6432Node\Blizzard Entertainment' -ErrorAction SilentlyContinue | ForEach-Object {
        $p = (Get-ItemProperty $_.PSPath -Name InstallPath).InstallPath
        if ($p) { Add-Root $p 'blizzard' }
    }
} catch { }

# ---------- 常见安装目录（覆盖 miHoYo / 鸣潮 / Riot / WeGame 等非 Steam 渠道） ----------
$commonNames = @(
    'Games', 'Epic Games', 'Riot Games', 'HoYoPlay', 'miHoYo', 'miHoYo Launcher',
    'Genshin Impact', 'ZenlessZoneZero Game', 'Star Rail', 'Wuthering Waves', 'Wuthering Waves Game',
    'Kuro Games', 'WeGame', 'Tencent Games', 'NetEase', 'Blizzard', 'Battle.net', 'Ubisoft',
    'GOG Games', 'Game', '游戏'
)
$drives = @(Get-PSDrive -PSProvider FileSystem -ErrorAction SilentlyContinue | Where-Object { $_.Root -match '^[A-Za-z]:\\$' } | ForEach-Object { $_.Root.TrimEnd('\') })
foreach ($d in $drives) {
    # Steam 库只收 steamapps\common，避免把整库的工具 exe 也当游戏名
    $lib = Join-Path $d 'SteamLibrary\steamapps\common'
    if (Test-Path -LiteralPath $lib) { Add-Root $lib 'steam' }
    foreach ($n in $commonNames) {
        $p = Join-Path $d $n
        if (Test-Path -LiteralPath $p) { Add-Root $p 'folder' }
    }
}

# ---------- 从这些目录里收集可执行文件名（只当兜底，宁可少收） ----------
$blockNames = @(
    'ffmpeg', 'ffplay', 'ffprobe', 'startgame', 'ccmini', 'ccgamerecord', 'uploadrecord',
    'wallpaper32', 'wallpaper64', 'wallpaperui', 'resourcecompiler', 'resourcecompiler32', 'resourcecompiler64',
    'winrtutil32', 'winrtutil64', 'neacclient', 'neacupdate', 'steam', 'steamwebhelper', 'steamservice',
    'epicgameslauncher', 'galaxyclient', 'wegame', 'riotclientservices', 'riotclientux', 'battle.net',
    'uplay', 'upc', 'origin', 'eadesktop', 'eaapp', 'gameoverlayui', 'dxsetup', 'vcredist_x64', 'vcredist_x86', 'upload_crash', 'crashreportclient'
)
function Walk-Exes {
    param([string]$Dir, [int]$Depth)
    if ($Depth -gt 5) { return }
    if ($names.Count -ge 250) { return }
    if ($script:dirs -ge 4000) { return }
    if (((Get-Date) - $script:started).TotalSeconds -gt 8) { return }
    $script:dirs++
    foreach ($f in @(Get-ChildItem -LiteralPath $Dir -File -Filter *.exe -ErrorAction SilentlyContinue)) {
        try {
            if ($f.Length -lt 8MB) { continue }
            $b = [System.IO.Path]::GetFileNameWithoutExtension($f.Name)
            if ($b -match $helper) { continue }
            if ($blockNames -contains $b.ToLowerInvariant()) { continue }
            if ($b.Length -lt 4) { continue }
            if (-not ($names -contains $b)) { $names.Add($b) }
        } catch { }
    }
    foreach ($sub in @(Get-ChildItem -LiteralPath $Dir -Directory -ErrorAction SilentlyContinue)) {
        if ($sub.Name -match '^(UnrealEngine|Engine|_CommonRedist|redist|DirectX|DotNet|CrashReport|logs?|steamapps)$') { continue }
        if ($sub.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { continue }
        Walk-Exes $sub.FullName ($Depth + 1)
        if ($names.Count -ge 250) { return }
    }
}
foreach ($r in @($roots)) {
    if ($names.Count -ge 250) { break }
    # 库根（XboxGames 之类）扫不出可执行名，跳过
    if ($r -match 'XboxGames$') { continue }
    Walk-Exes $r 0
}

$script:dirs = 0
$script:started = Get-Date

$out = @{
    at     = (Get-Date).ToString('o')
    roots  = @($roots)
    names  = @($names)
    stats  = $stats
    drives = @($drives)
}
$json = $out | ConvertTo-Json -Depth 4 -Compress
[System.IO.File]::WriteAllText((Join-Path $BridgeDir 'games-auto.json'), $json, (New-Object System.Text.UTF8Encoding($false)))
[pscustomobject]@{ roots = $roots.Count; names = $names.Count; stats = $stats } | ConvertTo-Json -Compress
