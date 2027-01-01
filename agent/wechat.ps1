# wechat.ps1
# WeChat (Weixin 4.x) message sidecar for the island widget.
# WeChat 4.x does not post Windows notifications, so this reads its chat list
# with UI Automation (read-only, the same approach Atrium uses: each row is a
# mmui::ChatSessionCell named "<chat>\n[<n>条] <summary>\n<time>\n[消息免打扰]"),
# diffs the unread counts and appends one JSON object per line to
# .bridge/wechat.jsonl. Nothing in WeChat is changed and no accessibility
# switches are turned on.
#
# Must run on Windows PowerShell 5.1 (powershell.exe), no modules, no admin.
# Started by the launcher as a sibling of electron (children of electron cannot
# enumerate other processes), not by the electron main process.

param([switch]$Dump)

$ErrorActionPreference = 'Stop'
$mutex = New-Object System.Threading.Mutex($false, 'Local\IslandWeChatSidecarV6')
if (-not $mutex.WaitOne(0)) { exit 0 }

$appDir    = Split-Path $PSScriptRoot -Parent
$bridgeDir = Join-Path $appDir '.bridge'
if (-not (Test-Path $bridgeDir)) { New-Item -ItemType Directory -Path $bridgeDir -Force | Out-Null }
$outPath   = Join-Path $bridgeDir 'wechat.jsonl'
$statePath = Join-Path $bridgeDir 'wechat-state.json'
$cmdPath   = Join-Path $bridgeDir 'wechat-cmd.json'
$stopFlag  = Join-Path $bridgeDir 'stop.flag'
$utf8      = New-Object System.Text.UTF8Encoding -ArgumentList $false

try { [System.IO.File]::WriteAllText($outPath, '', $utf8) } catch { }

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

# Win32 helper: WeChat switches chats on a posted mouse click, which never
# activates its window (useful when a game or fullscreen video is in front).
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class W32Input {
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT p);
    public static void ClickPost(IntPtr hWnd, int x, int y) {
        IntPtr lp = (IntPtr)((y << 16) | (x & 0xFFFF));
        PostMessage(hWnd, 0x0201, (IntPtr)1, lp);
        System.Threading.Thread.Sleep(70);
        PostMessage(hWnd, 0x0202, IntPtr.Zero, lp);
    }
}
'@

function Write-Log {
    param([string]$Message)
    if ($null -eq $Message) { $Message = '' }
    [Console]::Error.WriteLine('[wechat] ' + ([regex]::Replace($Message, "[\r\n]+", ' ')))
}

function Emit {
    param($Object)
    try {
        $json = ConvertTo-Json -InputObject $Object -Depth 8 -Compress
        [System.IO.File]::AppendAllText($outPath, $json + "`n", $utf8)
        $fi = New-Object System.IO.FileInfo($outPath)
        if ($fi.Exists -and $fi.Length -gt 4MB) {
            [System.IO.File]::WriteAllText($outPath, '', $utf8)
        }
    } catch { }
}

$script:lastHealthKey = ''
function Emit-Health {
    param([string]$Status, [string]$Message)
    $key = $Status + '|' + $Message
    if ($key -eq $script:lastHealthKey) { return }
    $script:lastHealthKey = $key
    Emit @{ t = 'health'; module = 'wechat'; status = $Status; message = $Message }
}

$cellClass = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ClassNameProperty, 'mmui::ChatSessionCell')
$script:heldCells = @()

# Main windows of the installed WeChat 4.x (class mmui::MainWindow).
# A window closed to the tray has no MainWindowHandle; the rows held from when
# it was last shown still read, which is the fallback below.
function Get-WeChatRoots {
    $roots = @()
    foreach ($name in @('Weixin', 'WeChat')) {
        $procs = @(Get-Process -Name $name -ErrorAction SilentlyContinue)
        foreach ($p in $procs) {
            $h = 0
            try { $h = [int64]$p.MainWindowHandle } catch { }
            if ($h -eq 0) { continue }
            try {
                $el = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$h)
                if ($el -and $el.Current.ClassName -eq 'mmui::MainWindow') { $roots += , $el }
            } catch { }
        }
    }
    return $roots
}

function Convert-Cell {
    param([string]$Name)
    if ([string]::IsNullOrWhiteSpace($Name)) { return $null }
    $lines = @($Name -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
    if ($lines.Count -eq 0) { return $null }
    $chat = $lines[0]
    if ([string]::IsNullOrWhiteSpace($chat)) { return $null }
    $unread = 0
    $summary = ''
    $muted = $false
    for ($i = 1; $i -lt $lines.Count; $i++) {
        $l = $lines[$i]
        if ($l -match '^\[(\d+)条\]\s*(.*)$') {
            $unread = [int]$Matches[1]
            if ($Matches[2]) { $summary = $Matches[2].Trim() }
            continue
        }
        if ($l -eq '消息免打扰') { $muted = $true; continue }
        if ($l -eq '已置顶') { continue }
        if ($l -eq '[语音通话]') { if ($summary -eq '') { $summary = $l }; continue }
        if ($l -match '^\d{1,2}:\d{2}$') { continue }
        if ($l -match '^(昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天])') { continue }
        if ($l -match '^\d{1,2}/\d{1,2}(/\d{1,2})?$') { continue }
        if ($l -match '^\d{4}[-/年]\d{1,2}') { continue }
        if ($summary -eq '') { $summary = $l }
    }
    $official = @('公众号', '订阅号', '服务号', '订阅号消息', '服务号消息') -contains $chat
    return [pscustomobject]@{
        chat     = $chat
        summary  = $summary
        unread   = $unread
        muted    = $muted
        official = $official
    }
}

function Read-Rows {
    $script:lastReadError = ''
    $cells = @()
    $roots = Get-WeChatRoots
    foreach ($root in $roots) {
        try {
            $found = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cellClass)
            if ($found -and $found.Count -gt 0) {
                $script:heldCells = @()
                for ($i = 0; $i -lt $found.Count; $i++) { $script:heldCells += $found.Item($i) }
                $cells = $script:heldCells
                break
            }
        } catch { $script:lastReadError = $_.Exception.Message }
    }
    if ($cells.Count -eq 0 -and $script:heldCells.Count -gt 0) {
        $alive = @()
        foreach ($c in $script:heldCells) {
            try { $null = $c.Current.Name; $alive += , $c } catch { }
        }
        $cells = $alive
    }
    $rows = @()
    foreach ($c in $cells) {
        try { $row = Convert-Cell -Name $c.Current.Name } catch { $row = $null }
        if ($row) { $rows += , $row }
    }
    return $rows
}

function Invoke-OpenChat {
    param([string]$Chat)
    if ([string]::IsNullOrWhiteSpace($Chat)) { return }
    $proc = Get-Process Weixin -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if (-not $proc) { Emit @{ t = 'log'; msg = "open '$Chat': WeChat is not running" }; return }
    $h = [IntPtr][int64]$proc.MainWindowHandle
    if (Open-Chat -Hwnd $h -Chat $Chat) {
        Write-Log "opened '$Chat' (posted click)"
        Emit @{ t = 'log'; msg = "open '$Chat' (posted click)" }
    } else {
        Write-Log "open '$Chat': failed"
        Emit @{ t = 'log'; msg = "open '$Chat': failed" }
    }
}

function Get-CurrentChatName {
    param($Root)
    try {
        $all = $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
        for ($i = 0; $i -lt $all.Count; $i++) {
            try {
                if (([string]$all.Item($i).Current.AutomationId) -match 'current_chat_name_label') { return [string]$all.Item($i).Current.Name }
            } catch { }
        }
    } catch { }
    return ''
}

function Find-ChatCell {
    param($Root, [string]$Chat)
    $cells = $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cellClass)
    for ($i = 0; $i -lt $cells.Count; $i++) {
        $c = $cells.Item($i)
        try { $row = Convert-Cell -Name $c.Current.Name } catch { $row = $null }
        if ($row -and $row.chat -eq $Chat) { return $c }
    }
    return $null
}

function Click-ChatCell {
    param([IntPtr]$Hwnd, $Cell)
    try {
        $br = $Cell.Current.BoundingRectangle
        if ($br.Width -lt 2 -or $br.Height -lt 2) { return $false }
        $pt = New-Object W32Input+POINT
        $pt.X = 0; $pt.Y = 0
        [void][W32Input]::ClientToScreen($Hwnd, [ref]$pt)
        $cx = [int]($br.X + $br.Width / 2) - $pt.X
        $cy = [int]($br.Y + $br.Height / 2) - $pt.Y
        [W32Input]::ClickPost($Hwnd, $cx, $cy)
        return $true
    } catch { return $false }
}

# Opens the chat with posted mouse clicks: WeChat switches the conversation but
# never gets activated, so a game or fullscreen video in front is undisturbed.
function Open-Chat {
    param([IntPtr]$Hwnd, [string]$Chat)
    for ($attempt = 0; $attempt -lt 2; $attempt++) {
        try { $root = [System.Windows.Automation.AutomationElement]::FromHandle($Hwnd) } catch { return $false }
        if ((Get-CurrentChatName -Root $root) -eq $Chat) { return $true }
        $cell = Find-ChatCell -Root $root -Chat $Chat
        if (-not $cell) { return $false }
        if (-not (Click-ChatCell -Hwnd $Hwnd -Cell $cell)) { return $false }
        for ($i = 0; $i -lt 12; $i++) {
            Start-Sleep -Milliseconds 250
            try { $root = [System.Windows.Automation.AutomationElement]::FromHandle($Hwnd) } catch { }
            if ($root -and (Get-CurrentChatName -Root $root) -eq $Chat) { return $true }
        }
    }
    return $false
}

# True when the foreground window covers a whole monitor (a game or a
# fullscreen video): in that case the reply must not steal focus.
if ($Dump) {
    $rows = @(Read-Rows)
    Write-Output ("rows={0}" -f $rows.Count)
    foreach ($r in $rows) { Write-Output ([pscustomobject]@{ chat = $r.chat; unread = $r.unread; muted = $r.muted; official = $r.official; summary = $r.summary } | ConvertTo-Json -Compress) }
    exit 0
}

# ---- persisted unread state: survives an island restart, avoids replaying ----
$state = @{}
if (Test-Path -LiteralPath $statePath) {
    try {
        $j = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($j -and $j.chats) {
            foreach ($p in $j.chats.PSObject.Properties) {
                $state[$p.Name] = @{ u = [int]$p.Value.u; s = [string]$p.Value.s }
            }
        }
    } catch { Write-Log 'state read failed' }
}

function Save-State {
    try {
        $chats = @{}
        foreach ($k in $state.Keys) { $chats[$k] = @{ u = [int]$state[$k].u; s = [string]$state[$k].s } }
        $json = ConvertTo-Json -InputObject @{ chats = $chats } -Depth 6 -Compress
        [System.IO.File]::WriteAllText($statePath, $json, $utf8)
    } catch { }
}

$baseline = ($state.Count -eq 0)
$cmdStamp = [datetime]::MinValue
try {
    if (Test-Path -LiteralPath $cmdPath) {
        $cmdStamp = (Get-Item -LiteralPath $cmdPath -ErrorAction Stop).LastWriteTimeUtc
    }
} catch { }

Write-Log ("start baseline={0} state={1}" -f $baseline, $state.Count)
Emit @{ t = 'ready'; module = 'wechat'; pid = $PID }
Emit-Health -Status 'starting' -Message '正在检测微信窗口'
$startedAt = Get-Date
$seenRows = 0
$idleLogged = $false
$heartbeatAt = Get-Date

while ($true) {
    if (Test-Path -LiteralPath $stopFlag) { break }

    $rows = @()
    try { $rows = @(Read-Rows) } catch { $script:lastReadError = $_.Exception.Message }
    if ($rows.Count -gt 0) {
        $script:lastReadError = ''
        Emit-Health -Status 'ok' -Message ("只读提醒正常 · {0} 个可见会话" -f $rows.Count)
        if (-not $idleLogged) { Write-Log ("reading {0} chats" -f $rows.Count); $idleLogged = $true }
        $stateDirty = $baseline
        foreach ($r in $rows) {
            $prev = $null
            if ($state.ContainsKey($r.chat)) { $prev = $state[$r.chat] }
            if (-not $baseline) {
                $pu = 0
                if ($prev) { $pu = [int]$prev.u }
                if ($r.unread -gt $pu -and -not $r.muted -and -not $r.official) {
                    $appPath = ''
                    try { $appPath = (Get-Process -Name Weixin,WeChat -ErrorAction SilentlyContinue | Select-Object -First 1).Path } catch { }
                    Emit @{
                        t      = 'wechat'
                        app    = 'wechat'
                        appPath = $appPath
                        chat   = $r.chat
                        body   = $r.summary
                        unread = $r.unread
                    }
                }
            }
            if (-not $prev -or [int]$prev.u -ne [int]$r.unread -or [string]$prev.s -ne [string]$r.summary) { $stateDirty = $true }
            $state[$r.chat] = @{ u = $r.unread; s = $r.summary }
        }
        if ($baseline) { $baseline = $false; Write-Log 'baseline taken' }
        $seenRows = $rows.Count
        # V5.1：只有未读数或摘要真正变化才写状态文件，不再每轮重复写盘。
        if ($stateDirty) { Save-State }
    } elseif ($script:lastReadError) {
        $msg = [string]$script:lastReadError
        if ($msg.Length -gt 120) { $msg = $msg.Substring(0, 120) }
        Emit-Health -Status 'error' -Message ('微信界面读取失败：' + $msg)
    } else {
        $wxRunning = @(Get-Process -Name Weixin, WeChat -ErrorAction SilentlyContinue).Count -gt 0
        if (-not $wxRunning) {
            Emit-Health -Status 'idle' -Message '微信未运行，提醒待命'
        } elseif ($state.Count -gt 0) {
            # 微信最小化到托盘时读不到列表是正常状态：沿用上次会话，不再亮黄灯
            Emit-Health -Status 'ok' -Message ("微信已最小化；沿用上次 {0} 个会话" -f $state.Count)
        } elseif (((Get-Date) - $startedAt).TotalSeconds -ge 15) {
            Emit-Health -Status 'warn' -Message '微信已运行但读不到会话；请打开主窗口，或检查是否换版'
        }
        if ($seenRows -eq 0 -and -not $idleLogged) {
            $idleLogged = $true
            Write-Log 'WeChat window not readable yet (open it once)'
        }
    }

    try {
        if (Test-Path -LiteralPath $cmdPath) {
            $fi = Get-Item -LiteralPath $cmdPath -ErrorAction Stop
            if ($fi.LastWriteTimeUtc -ne $cmdStamp) {
                $cmdStamp = $fi.LastWriteTimeUtc
                $cmd = Get-Content -LiteralPath $cmdPath -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($cmd -and $cmd.open) { Invoke-OpenChat -Chat ([string]$cmd.open) }
            }
        }
    } catch { }

    if (((Get-Date) - $heartbeatAt).TotalSeconds -ge 10) { $heartbeatAt = Get-Date; Emit @{ t = 'heartbeat'; ts = (Get-Date).ToString('o') } }
    Start-Sleep -Milliseconds $(if ($rows.Count -gt 0) { 2500 } else { 4000 })
}

exit 0
