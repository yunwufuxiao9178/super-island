# Island media bridge (Windows PowerShell 5.1, ASCII only).
# stdout: JSON lines  ->  Electron main
# stdin : not used; commands arrive via %LOCALAPPDATA%\IslandBridge\cmd.json
$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# single instance guard
$mutex = New-Object System.Threading.Mutex($false, 'Local\IslandMediaSidecarV6')
if (-not $mutex.WaitOne(0)) { exit 0 }
$bridgeDir = Join-Path $PSScriptRoot '..\.bridge'
$bridgeDir = [System.IO.Path]::GetFullPath($bridgeDir)
if (-not (Test-Path $bridgeDir)) { New-Item -ItemType Directory -Path $bridgeDir -Force | Out-Null }
$cmdFile = Join-Path $bridgeDir 'cmd.json'
$hasArtHelper = Test-Path (Join-Path $PSScriptRoot 'art\dist\island-art.exe')

$script:evtFile = Join-Path $bridgeDir 'media.jsonl'
$script:utf8 = New-Object System.Text.UTF8Encoding($false)
try { [System.IO.File]::WriteAllText($script:evtFile, '', $script:utf8) } catch { }
$script:stopFlag = Join-Path $bridgeDir 'stop.flag'
$script:evtWrites = 0
function Send-Line($obj) {
  try {
    $json = $obj | ConvertTo-Json -Compress -Depth 4
    [System.IO.File]::AppendAllText($script:evtFile, $json + "`n", $script:utf8)
    # 事件流滚动：超过 4MB 就清空，避免长期运行把盘塞满（主进程按偏移尾随，回绕安全）
    $script:evtWrites++
    if (($script:evtWrites % 200) -eq 0) {
      $fi = New-Object System.IO.FileInfo($script:evtFile)
      if ($fi.Exists -and $fi.Length -gt 4MB) {
        [System.IO.File]::WriteAllText($script:evtFile, '', $script:utf8)
      }
    }
  } catch { }
}

# ---------------- Win32 / CoreAudio ----------------
$cs = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class IslandNative {
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")]
  public static extern bool GetCursorPos(out POINT pt);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")]
  public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")]
  public static extern short GetAsyncKeyState(int vKey);

  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  private class MMDeviceEnumeratorComObject { }

  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
  }
  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IMMDevice {
    int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
  }
  [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IAudioEndpointVolume {
    int RegisterControlChangeNotify(IntPtr notify);
    int UnregisterControlChangeNotify(IntPtr notify);
    int GetChannelCount(out int count);
    int SetMasterVolumeLevel(float level, Guid ctx);
    int SetMasterVolumeLevelScalar(float level, Guid ctx);
    int GetMasterVolumeLevel(out float level);
    int GetMasterVolumeLevelScalar(out float level);
    int SetChannelVolumeLevel(uint ch, float level, Guid ctx);
    int SetChannelVolumeLevelScalar(uint ch, float level, Guid ctx);
    int GetChannelVolumeLevel(uint ch, out float level);
    int GetChannelVolumeLevelScalar(uint ch, out float level);
    int SetMute(bool mute, Guid ctx);
    int GetMute(out bool mute);
  }

  private static IAudioEndpointVolume _vol;
  private static readonly Guid IID_IAudioEndpointVolume = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");

  private static IAudioEndpointVolume Volume() {
    if (_vol != null) return _vol;
    var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
    IMMDevice dev;
    int hr = enumerator.GetDefaultAudioEndpoint(0, 1, out dev); // eRender, eMultimedia
    if (hr != 0) throw new COMException("GetDefaultAudioEndpoint", hr);
    object o;
    Guid iid = IID_IAudioEndpointVolume;
    hr = dev.Activate(ref iid, 23 /*CLSCTX_ALL*/, IntPtr.Zero, out o);
    if (hr != 0) throw new COMException("Activate", hr);
    _vol = (IAudioEndpointVolume)o;
    return _vol;
  }

  public static float GetVolume() {
    try { float v; Volume().GetMasterVolumeLevelScalar(out v); return v; } catch { return -1f; }
  }
  public static bool SetVolume(float v) {
    try {
      if (v < 0f) v = 0f; if (v > 1f) v = 1f;
      Volume().SetMasterVolumeLevelScalar(v, Guid.Empty); return true;
    } catch { return false; }
  }
  public static bool GetMute() { try { bool m; Volume().GetMute(out m); return m; } catch { return false; } }
  public static bool SetMute(bool m) { try { Volume().SetMute(m, Guid.Empty); return true; } catch { return false; } }
}
'@
try { Add-Type -TypeDefinition $cs -Language CSharp -ErrorAction Stop } catch { Send-Line @{ t = 'error'; where = 'addtype'; msg = $_.Exception.Message } }

$csApp = @'
using System;
using System.Runtime.InteropServices;

public static class AppVolume {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  private class MMDeviceEnumeratorComObject { }

  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
  }

  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IMMDevice {
    int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
  }

  [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IAudioSessionManager2 {
    int GetAudioSessionControl(ref Guid audioSessionGuid, int streamFlags, out IntPtr sessionControl);
    int GetSimpleAudioVolume(ref Guid audioSessionGuid, int streamFlags, out IntPtr simpleVolume);
    int GetSessionEnumerator(out IAudioSessionEnumerator sessionEnum);
  }

  [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IAudioSessionEnumerator {
    int GetCount(out int sessionCount);
    int GetSession(int sessionCount, out IAudioSessionControl2 session);
  }

  [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IAudioSessionControl2 {
    int GetState(out int state);
    int GetDisplayName(out IntPtr name);
    int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string name, ref Guid eventContext);
    int GetIconPath(out IntPtr path);
    int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string path, ref Guid eventContext);
    int GetGroupingParam(out Guid groupingParam);
    int SetGroupingParam(ref Guid groupingParam, ref Guid eventContext);
    int RegisterAudioSessionNotification(IntPtr newNotifications);
    int UnregisterAudioSessionNotification(IntPtr newNotifications);
    int GetSessionIdentifier(out IntPtr id);
    int GetSessionInstanceIdentifier(out IntPtr id);
    int GetProcessId(out int pid);
    int IsSystemSoundsSession();
    int SetDuckingPreference(bool optOut);
  }

  [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface ISimpleAudioVolume {
    int SetMasterVolume(float level, ref Guid eventContext);
    int GetMasterVolume(out float level);
    int SetMute(bool mute, ref Guid eventContext);
    int GetMute(out bool mute);
  }

  private static IAudioSessionEnumerator Sessions() {
    var e = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
    IMMDevice dev;
    int hr = e.GetDefaultAudioEndpoint(0, 1, out dev);
    if (hr != 0 || dev == null) throw new Exception("default endpoint " + hr);
    object o;
    Guid iid = typeof(IAudioSessionManager2).GUID;
    hr = dev.Activate(ref iid, 23, IntPtr.Zero, out o);
    if (hr != 0 || o == null) throw new Exception("activate " + hr);
    var mgr = (IAudioSessionManager2)o;
    IAudioSessionEnumerator en;
    hr = mgr.GetSessionEnumerator(out en);
    if (hr != 0 || en == null) throw new Exception("enumerate " + hr);
    return en;
  }

  public static float GetVolume(int[] pids) {
    if (pids == null || pids.Length == 0) return -1f;
    try {
      var en = Sessions();
      int n;
      if (en.GetCount(out n) != 0) return -1f;
      for (int i = 0; i < n; i++) {
        IAudioSessionControl2 c;
        if (en.GetSession(i, out c) != 0 || c == null) continue;
        int pid;
        c.GetProcessId(out pid);
        if (Array.IndexOf(pids, pid) < 0) continue;
        var sv = c as ISimpleAudioVolume;
        if (sv == null) continue;
        float v;
        if (sv.GetMasterVolume(out v) != 0) continue;
        return v;
      }
    } catch { }
    return -1f;
  }

  public static bool GetMute(int[] pids) {
    try { var en=Sessions(); int n; if(en.GetCount(out n)!=0)return false; for(int i=0;i<n;i++){ IAudioSessionControl2 c; if(en.GetSession(i,out c)!=0||c==null)continue; int pid;c.GetProcessId(out pid);if(Array.IndexOf(pids,pid)<0)continue;var sv=c as ISimpleAudioVolume;if(sv==null)continue;bool m;if(sv.GetMute(out m)==0)return m; } } catch {} return false;
  }
  public static bool SetMute(int[] pids, bool m) {
    if(pids==null||pids.Length==0)return false; try { var en=Sessions();int n;if(en.GetCount(out n)!=0)return false;bool done=false;for(int i=0;i<n;i++){IAudioSessionControl2 c;if(en.GetSession(i,out c)!=0||c==null)continue;int pid;c.GetProcessId(out pid);if(Array.IndexOf(pids,pid)<0)continue;var sv=c as ISimpleAudioVolume;if(sv==null)continue;var ctx=Guid.Empty;if(sv.SetMute(m,ref ctx)==0)done=true;}return done;}catch{}return false;
  }

  public static bool SetVolume(int[] pids, float v) {
    if (pids == null || pids.Length == 0) return false;
    if (v < 0f) v = 0f;
    if (v > 1f) v = 1f;
    try {
      var en = Sessions();
      int n;
      if (en.GetCount(out n) != 0) return false;
      bool done = false;
      for (int i = 0; i < n; i++) {
        IAudioSessionControl2 c;
        if (en.GetSession(i, out c) != 0 || c == null) continue;
        int pid;
        c.GetProcessId(out pid);
        if (Array.IndexOf(pids, pid) < 0) continue;
        var sv = c as ISimpleAudioVolume;
        if (sv == null) continue;
        var ctx = Guid.Empty;
        if (sv.SetMasterVolume(v, ref ctx) == 0) done = true;
      }
      return done;
    } catch { }
    return false;
  }
}
'@
try { Add-Type -TypeDefinition $csApp -Language CSharp -ErrorAction Stop } catch { Send-Line @{ t = 'error'; where = 'appvolume'; msg = $_.Exception.Message } }

function Get-MusicPids($appId) {
  $list = @()
  if ([string]::IsNullOrWhiteSpace($appId)) { return ,$list }
  $a = ([string]$appId).ToLowerInvariant()
  try {
    $list = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $a.Contains($_.ProcessName.ToLowerInvariant()) } | ForEach-Object { [int]$_.Id })
  } catch { }
  # Apple Music 的播放音频其实在 AMPLibraryAgent / AMPDevicesAgent 里，不在 AppleMusic.exe
  # 主进程里（AppleMusic.exe 那个会话 state=Inactive、peak 恒 0，是静音的空壳）。
  # 只按 appId 匹配会漏掉真正出声的进程，导致"拖动音量没效果"。
  if ($a.Contains('applemusic')) {
    try {
      $extra = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match 'AMPLibraryAgent|AMPDevicesAgent|AppleMusic' } | ForEach-Object { [int]$_.Id })
      $list = @($list + $extra | Select-Object -Unique)
    } catch { }
  }
  return ,$list
}

$script:appVolPids = @()
function Read-Volume($appId) {
  if ($appId -and $script:appVolPids.Count -eq 0) { $script:appVolPids = Get-MusicPids $appId }
  $v = -1.0
  if ($script:appVolPids.Count -gt 0) { $v = [AppVolume]::GetVolume([int[]]$script:appVolPids) }
  # 会话找不到（播放器重启换了 PID）就刷新 PID 再试一次，避免缓存永久失效让 UI 一直显示旧音量
  if ($v -lt 0 -and $appId) {
    $fresh = Get-MusicPids $appId
    if ($fresh.Count -gt 0) { $script:appVolPids = $fresh; $v = [AppVolume]::GetVolume([int[]]$script:appVolPids) }
  }
  if ($v -lt 0) { return -1 }   # 读不到播放器自己的音量：不拿系统音量冒充
  return [math]::Round($v, 3)
}


# ---------------- WinRT async helper ----------------
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.IsGenericMethod })[0]
function Await($op, $resultType) {
  $netTask = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
  $netTask.Wait(-1) | Out-Null
  $netTask.Result
}

$T_Mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$T_Props = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]
$T_Stream = [Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType = WindowsRuntime]

$script:mgr = $null
function Get-Mgr {
  if ($null -ne $script:mgr) { return $script:mgr }
  try {
    $script:mgr = Await ($T_Mgr::RequestAsync()) $T_Mgr
  } catch {
    $script:mgr = $null
    Send-Line @{ t = 'error'; where = 'smtc-manager'; msg = $_.Exception.Message }
  }
  return $script:mgr
}

function Get-ArtDataUrl($thumb) {
  try {
    $stream = Await ($thumb.OpenReadAsync()) $T_Stream
    $net = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream)
    $ms = New-Object System.IO.MemoryStream
    $net.CopyTo($ms)
    $bytes = $ms.ToArray()
    $ms.Dispose(); $net.Dispose()
    $mime = 'image/jpeg'
    if ($bytes.Length -gt 4 -and $bytes[0] -eq 0x89 -and $bytes[1] -eq 0x50) { $mime = 'image/png' }
    return 'data:' + $mime + ';base64,' + [Convert]::ToBase64String($bytes)
  } catch { return $null }
}

$musicMarkers = @('applemusic', 'spotify', 'cloudmusic', 'qqmusic', 'foobar', 'musicbee', 'vlc', 'potplayer', 'zune')
$script:selectedAppId = ''
$script:preferredPlayer = ''
$script:settingsStamp = 0
function Update-MediaSettings {
  $now = (Get-Date).Ticks
  if ($now - $script:settingsStamp -lt 50000000) { return }
  $script:settingsStamp = $now
  try {
    $cfg = Get-Content -LiteralPath (Join-Path $bridgeDir 'settings.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $script:preferredPlayer = ([string]$cfg.music.preferredPlayer).ToLowerInvariant()
  } catch { }
}
function Get-SessionList($mgr) {
  $list = @()
  try {
    foreach ($s in @($mgr.GetSessions())) {
      $id = [string]$s.SourceAppUserModelId
      $playing = $false
      try { $playing = ($s.GetPlaybackInfo().PlaybackStatus -eq 'Playing') } catch { }
      $list += @{ appId = $id; playing = $playing; name = ($id -replace '!.*$','' -replace '\.exe$','') }
    }
  } catch { }
  return ,$list
}
function Select-Session($mgr) {
  Update-MediaSettings
  try {
    $sessions = @($mgr.GetSessions())
    if ($sessions.Count -eq 0) { return $null }
    if ($script:selectedAppId) {
      foreach ($s in $sessions) { if ([string]$s.SourceAppUserModelId -eq $script:selectedAppId) { return $s } }
      $script:selectedAppId = ''
    }
    if ($script:preferredPlayer) {
      foreach ($s in $sessions) { if (([string]$s.SourceAppUserModelId).ToLowerInvariant().Contains($script:preferredPlayer)) { return $s } }
    }
    foreach ($s in $sessions) {
      $id = [string]$s.SourceAppUserModelId
      foreach ($m in $musicMarkers) { if ($id.ToLower().Contains($m)) { return $s } }
    }
    $cur = $mgr.GetCurrentSession()
    if ($null -ne $cur) {
      $id = ([string]$cur.SourceAppUserModelId).ToLower()
      if ($id.Contains('electron') -or $id.Contains('deepseek')) { return $null }
      return $cur
    }
  } catch { }
  return $null
}

# ---------------- DSH window title ----------------
$script:dshHwnd = [IntPtr]::Zero
$script:dshHwndAge = [datetime]::MinValue
function Get-DshTitle {
  if ($script:dshHwnd -ne [IntPtr]::Zero -and [IslandNative]::IsWindow($script:dshHwnd)) {
    $sb = New-Object System.Text.StringBuilder 1024
    [void][IslandNative]::GetWindowText($script:dshHwnd, $sb, $sb.Capacity)
    if ($sb.Length -gt 0) { return $sb.ToString() }
  }
  if (([datetime]::UtcNow - $script:dshHwndAge).TotalSeconds -lt 5) { return '' }
  $script:dshHwndAge = [datetime]::UtcNow
  $script:dshHwnd = [IntPtr]::Zero
  $proc = Get-Process -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle -like '*DeepSeek Harness*' } |
    Select-Object -First 1
  if ($null -ne $proc) { $script:dshHwnd = $proc.MainWindowHandle }
  if ($script:dshHwnd -ne [IntPtr]::Zero) {
    $sb = New-Object System.Text.StringBuilder 1024
    [void][IslandNative]::GetWindowText($script:dshHwnd, $sb, $sb.Capacity)
    return $sb.ToString()
  }
  return ''
}

$stringsPath = Join-Path $PSScriptRoot 'strings.json'
$S = @{ run = 'running'; wait = 'waiting'; fail = 'failed'; ask = '' }
try {
  if (Test-Path $stringsPath) {
    $o = (Get-Content -LiteralPath $stringsPath -Raw -Encoding UTF8) | ConvertFrom-Json
    $S.run = [string]$o.run; $S.wait = [string]$o.wait; $S.fail = [string]$o.fail
  }
} catch { }

$script:lastDshState = ''
function Update-DshState {
  $title = Get-DshTitle
  $state = 'idle'
  if ($title.Contains([string]$S.fail)) { $state = 'fail' }
  elseif ($title.Contains([string]$S.wait)) { $state = 'wait' }
  elseif ($S.ask -and $title.Contains([string]$S.ask)) { $state = 'wait' }
  elseif ($title.Contains([string]$S.run)) { $state = 'run' }
  $nowTs = (Get-Date).Ticks
  if ($state -ne $script:lastDshState -or ($script:lastDshSent -eq $null) -or ($nowTs - $script:lastDshSent) -gt 30000000) {
    $script:lastDshState = $state
    $script:lastDshSent = $nowTs
    Send-Line @{ t = 'dsh'; state = $state }
  }
}

# ---------------- media poll ----------------
$script:lastArtKey = ''
$script:lastMediaPlaying = $false
$script:lastMediaSig = ''
$script:lastMediaSentAt = [datetime]::MinValue
function Poll-Media([bool]$Force = $false) {
  $mgr = Get-Mgr
  if ($null -eq $mgr) { $script:lastMediaPlaying = $false; Send-Line @{ t = 'media'; ok = $false }; return }
  $s = Select-Session $mgr
  $nowUtc = [datetime]::UtcNow
  if ($null -eq $s) {
    $script:lastMediaPlaying = $false
    $vol0 = Read-Volume ''
    $mut0 = [IslandNative]::GetMute()
    $sig0 = "none|$vol0|$mut0"
    if (-not $Force -and $sig0 -eq $script:lastMediaSig -and ($nowUtc - $script:lastMediaSentAt).TotalSeconds -lt 10) { return }
    $script:lastMediaSig = $sig0
    $script:lastMediaSentAt = $nowUtc
    Send-Line @{ t = 'media'; ok = $true; playing = $false; status = 'none'; title = ''; artist = ''; album = ''; appId = ''; pos = 0; dur = 0; posAt = 0; vol = $vol0; muted = $mut0; artKey = '' }
    return
  }
  $out = @{ t = 'media'; ok = $true; sessions = (Get-SessionList $mgr) }
  try {
    $info = $s.GetPlaybackInfo()
    $out.status = [string]$info.PlaybackStatus
    $out.playing = ($info.PlaybackStatus -eq 'Playing')
    $out.appId = [string]$s.SourceAppUserModelId
    $out.shuffle = [bool]$info.IsShuffleActive
    $out.repeat = [string]$info.AutoRepeatMode
    $out.canShuffle = [bool]$info.Controls.IsShuffleEnabled
    $out.canRepeat = [bool]$info.Controls.IsRepeatEnabled
  } catch { $out.playing = $false; $out.status = 'unknown'; $out.appId = '' }
  try {
    $p = Await ($s.TryGetMediaPropertiesAsync()) $T_Props
    $out.title = [string]$p.Title
    $out.artist = [string]$p.Artist
    $out.album = [string]$p.AlbumTitle
    $key = $out.title + '|' + $out.artist
    if (-not $hasArtHelper -and $key -ne $script:lastArtKey -and $null -ne $p.Thumbnail) {
      $art = Get-ArtDataUrl $p.Thumbnail
      if ($null -ne $art) {
        $script:lastArtKey = $key
        $out.art = $art
      }
    }
  } catch { $out.title = ''; $out.artist = ''; $out.album = '' }
  try {
    $tl = $s.GetTimelineProperties()
    $pos = $tl.Position.TotalSeconds
    $dur = $tl.EndTime.TotalSeconds
    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($out.playing -and $dur -gt 0) {
      try {
        $upd = $tl.LastUpdatedTime
        if ($upd.Year -gt 2000) {
          $elapsed = ([DateTimeOffset]::UtcNow - $upd).TotalSeconds
          if ($elapsed -gt 0 -and $elapsed -lt ($dur + 30)) {
            $pos = [Math]::Min($dur, $pos + $elapsed)
          }
        }
      } catch { }
    }
    $out.pos = [math]::Round([Math]::Max(0, $pos), 2)
    $out.dur = [math]::Round([Math]::Max(0, $dur), 2)
    $out.posAt = $nowMs
  } catch { $out.pos = 0; $out.dur = 0; $out.posAt = 0 }
  if ($script:lastAppId -ne $out.appId) { $script:appVolPids = @(); $script:lastAppId = $out.appId }
  $vNow = (Read-Volume $out.appId)
  if ($vNow -lt 0 -and $null -ne $script:lastVol) { $out.vol = $script:lastVol } else { $out.vol = $vNow; if ($vNow -ge 0) { $script:lastVol = $vNow } }
  $out.muted = [AppVolume]::GetMute([int[]]$script:appVolPids)
  $script:lastMediaPlaying = [bool]$out.playing
  if (-not $Force -and -not $out.playing) {
    $sig = "$($out.status)|$($out.title)|$($out.artist)|$($out.pos)|$($out.dur)|$($out.vol)|$($out.muted)|$($out.appId)|$($out.shuffle)|$($out.repeat)"
    if ($sig -eq $script:lastMediaSig -and ($nowUtc - $script:lastMediaSentAt).TotalSeconds -lt 10) { return }
    $script:lastMediaSig = $sig
  } else {
    $script:lastMediaSig = ''
  }
  $script:lastMediaSentAt = $nowUtc
  Send-Line $out
}

# ---------------- commands ----------------
function Invoke-Command($c) {
  $mgr = Get-Mgr
  $s = $null
  if ($null -ne $mgr) { $s = Select-Session $mgr }
  switch ([string]$c.c) {
    'play' { if ($s) { [void]$s.TryPlayAsync() } }
    'pause' { if ($s) { [void]$s.TryPauseAsync() } }
    'toggle' { if ($s) { [void]$s.TryTogglePlayPauseAsync() } }
    'next' { if ($s) { [void]$s.TrySkipNextAsync() } }
    'prev' { if ($s) { [void]$s.TrySkipPreviousAsync() } }
    'seek' {
      if ($s) {
        $ticks = [long]([double]$c.v * 10000000)
        [void]$s.TryChangePlaybackPositionAsync($ticks)
      }
    }
    'vol' {
      $pids = @()
      $sid = ''
      if ($s) { try { $sid = [string]$s.SourceAppUserModelId } catch { } }
      $pids = Get-MusicPids $sid
      if ($pids.Count -eq 0) { $pids = $script:appVolPids }
      # 只调播放器自己的会话；没有会话就什么都不做（以前会退化成改系统音量）
      if ($pids.Count -gt 0) { [void][AppVolume]::SetVolume([int[]]$pids, [double]$c.v) }
    }
    'session' { $script:selectedAppId = [string]$c.v; $script:appVolPids = @() }
    'shuffle' { if ($s) { try { [void]$s.TryChangeShuffleActiveAsync([bool]$c.v) } catch { } } }
    'repeat' {
      if ($s) {
        try {
          $mode = if ([string]$c.v -eq 'Track') { [Windows.Media.Playback.MediaPlaybackAutoRepeatMode]::Track } elseif ([string]$c.v -eq 'List') { [Windows.Media.Playback.MediaPlaybackAutoRepeatMode]::List } else { [Windows.Media.Playback.MediaPlaybackAutoRepeatMode]::None }
          [void]$s.TryChangeAutoRepeatModeAsync($mode)
        } catch { }
      }
    }
    'mute' {
      $sid = ''; if ($s) { $sid = [string]$s.SourceAppUserModelId }
      $pids = Get-MusicPids $sid
      if ($pids.Count -gt 0) { [void][AppVolume]::SetMute([int[]]$pids, [bool]$c.v) }
    }
    'resync' { $script:mgr = $null }
  }
  Poll-Media $true
}

$script:lastSeq = [long]-1
# 启动基线：先记下当前命令文件里的 seq，只执行之后新写入的命令（避免重放上次退出前的动作）
try {
  if (Test-Path $cmdFile) {
    $raw0 = Get-Content -LiteralPath $cmdFile -Raw -Encoding UTF8
    if ($raw0) { $o0 = $raw0 | ConvertFrom-Json; if ($null -ne $o0 -and $null -ne $o0.seq) { $script:lastSeq = [long]$o0.seq } }
  }
} catch { }
function Check-Commands {
  if (-not (Test-Path $cmdFile)) { return }
  try {
    # 按修改时间判断，避免 20Hz 循环里反复读盘
    $fi = Get-Item -LiteralPath $cmdFile -ErrorAction Stop
    if ($fi.LastWriteTimeUtc.Ticks -eq $script:lastCmdTicks) { return }
    $script:lastCmdTicks = $fi.LastWriteTimeUtc.Ticks
    $raw = Get-Content -LiteralPath $cmdFile -Raw -Encoding UTF8
    if ([string]::IsNullOrWhiteSpace($raw)) { return }
    $obj = $raw | ConvertFrom-Json
    if ($null -eq $obj) { return }
    $seq = [long]$obj.seq
    if ($seq -le $script:lastSeq) { return }
    $script:lastSeq = $seq
    Invoke-Command $obj
  } catch { }
}

# ---------------- click watch ----------------
$script:prevDown = $false
function Check-Click {
  $down = (([IslandNative]::GetAsyncKeyState(0x01)) -band 0x8000) -ne 0
  if ($down -and -not $script:prevDown) {
    try {
      $pt = New-Object IslandNative+POINT
      if ([IslandNative]::GetCursorPos([ref]$pt)) {
        Send-Line @{ t = 'click'; x = $pt.X; y = $pt.Y }
      }
    } catch { }
  }
  $script:prevDown = $down
}

# ---------------- main loop ----------------
Send-Line @{ t = 'ready'; pid = $PID }
$script:lastMedia = [datetime]::MinValue
$script:lastTitle = [datetime]::MinValue

while ($true) {
  if (Test-Path $script:stopFlag) { break }
  $now = [datetime]::UtcNow
  $mediaInterval = if ($script:lastMediaPlaying) { 1000 } else { 3000 }
  if (($now - $script:lastMedia).TotalMilliseconds -ge $mediaInterval) {
    $script:lastMedia = $now
    try { Poll-Media } catch { $script:lastMediaPlaying = $false; Send-Line @{ t = 'error'; where = 'media'; msg = $_.Exception.Message } }
  }
  if (($now - $script:lastTitle).TotalMilliseconds -ge 1000) {
    $script:lastTitle = $now
    try { Update-DshState } catch { }
  }
  try { Check-Click } catch { }
  try { Check-Commands } catch { }
  Start-Sleep -Milliseconds 100
}
