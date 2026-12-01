# Island music watcher (Windows PowerShell 5.1, ASCII only).
# Resident, edge-triggered: launches the island when music starts playing
# while the island itself is not running. ~2s poll, negligible CPU.
$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# single instance guard
$mutex = New-Object System.Threading.Mutex($false, 'Local\IslandMusicWatcher')
if (-not $mutex.WaitOne(0)) { exit 0 }

$appDir = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$launchVbs = Join-Path $appDir '启动灵动岛.vbs'
$logFile = Join-Path $appDir '.bridge\watch.log'
function Log($s) {
  try { Add-Content -LiteralPath $logFile -Value ((Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '  ' + $s) -Encoding UTF8 } catch { }
}

# ---------------- WinRT SMTC bootstrap ----------------
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.IsGenericMethod })[0]
function Await($op, $resultType) {
  $netTask = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
  $netTask.Wait(-1) | Out-Null
  $netTask.Result
}
$T_Mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$script:mgr = $null
function Get-Mgr {
  if ($null -ne $script:mgr) { return $script:mgr }
  try { $script:mgr = Await ($T_Mgr::RequestAsync()) $T_Mgr } catch { $script:mgr = $null }
  return $script:mgr
}

$musicMarkers = @('applemusic', 'spotify', 'cloudmusic', 'qqmusic', 'foobar', 'musicbee', 'vlc', 'potplayer', 'zune')
function Test-Playing {
  $mgr = Get-Mgr
  if ($null -eq $mgr) { return $false }
  try {
    $sessions = @($mgr.GetSessions())
    foreach ($s in $sessions) {
      $id = ([string]$s.SourceAppUserModelId).ToLower()
      $marked = $false
      foreach ($m in $musicMarkers) { if ($id.Contains($m)) { $marked = $true; break } }
      if ($marked -and ([string]$s.GetPlaybackInfo().PlaybackStatus) -eq 'Playing') { return $true }
    }
    $cur = $mgr.GetCurrentSession()
    if ($null -ne $cur) {
      $id = ([string]$cur.SourceAppUserModelId).ToLower()
      if (-not ($id.Contains('electron') -or $id.Contains('deepseek'))) {
        if (([string]$cur.GetPlaybackInfo().PlaybackStatus) -eq 'Playing') { return $true }
      }
    }
  } catch { }
  return $false
}

# ---------------- island running? ----------------
function Test-IslandRunning {
  try {
    $procs = Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue
    foreach ($p in $procs) { if ($p.CommandLine -like "*$appDir*") { return $true } }
  } catch { }
  return $false
}

function Start-Island {
  try {
    Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + $launchVbs + '"') -WindowStyle Hidden
    Log 'music started -> launched island'
  } catch { Log ('launch failed: ' + $_.Exception.Message) }
}

# ---------------- main loop ----------------
$lastPlaying = $false
Log 'watcher started'
while ($true) {
  Start-Sleep -Seconds 2
  $playing = Test-Playing
  if ($playing -and -not $lastPlaying -and -not (Test-IslandRunning)) { Start-Island }
  $lastPlaying = $playing
}
