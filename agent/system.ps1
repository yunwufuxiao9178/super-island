# Super Island V6 system bridge. Windows PowerShell 5.1, no third-party modules.
$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
$mutex = New-Object System.Threading.Mutex($false, 'Local\IslandSystemSidecarV6')
if (-not $mutex.WaitOne(0)) { exit 0 }
$bridge = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\.bridge'))
if (-not (Test-Path $bridge)) { New-Item -ItemType Directory -Path $bridge -Force | Out-Null }
$outFile = Join-Path $bridge 'system.jsonl'
$cmdFile = Join-Path $bridge 'system-cmd.json'
$stopFlag = Join-Path $bridge 'stop.flag'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($outFile, '', $utf8)
$script:writes = 0
function Emit($o) {
  try {
    [System.IO.File]::AppendAllText($outFile, ($o | ConvertTo-Json -Depth 5 -Compress) + "`n", $utf8)
    $script:writes++
    if (($script:writes % 200) -eq 0) { $f = Get-Item $outFile -ErrorAction SilentlyContinue; if ($f -and $f.Length -gt 4MB) { [System.IO.File]::WriteAllText($outFile, '', $utf8) } }
  } catch { }
}

$native = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class IslandSystemNative {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] private class MMDeviceEnumeratorComObject { }
  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IMMDeviceEnumerator { int EnumAudioEndpoints(int a,int b,out IntPtr c); int GetDefaultAudioEndpoint(int a,int b,out IMMDevice d); }
  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IMMDevice { int Activate(ref Guid iid,int c,IntPtr p,[MarshalAs(UnmanagedType.Interface)] out object o); }
  [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IAudioEndpointVolume {
    int A(IntPtr p); int B(IntPtr p); int C(out uint c); int D(float l,Guid g); int E(float l,Guid g); int F(out float l);
    int GetMasterVolumeLevelScalar(out float l); int H(uint c,float l,Guid g); int I(uint c,out float l); int J(uint c,out float l);
    int K(uint c,float l,Guid g); int SetMute(bool m,Guid g); int GetMute(out bool m);
  }
  private static IAudioEndpointVolume v;
  private static IAudioEndpointVolume V() {
    if (v != null) return v;
    var e=(IMMDeviceEnumerator)new MMDeviceEnumeratorComObject(); IMMDevice d;
    Marshal.ThrowExceptionForHR(e.GetDefaultAudioEndpoint(0,1,out d)); object o;
    Guid i=new Guid("5CDF2C82-841E-4546-9722-0CF74078229A"); Marshal.ThrowExceptionForHR(d.Activate(ref i,23,IntPtr.Zero,out o));
    v=(IAudioEndpointVolume)o; return v;
  }
  public static float GetVolume() { try { float x; V().GetMasterVolumeLevelScalar(out x); return x; } catch { return -1; } }
  public static bool SetVolume(float x) { try { if(x<0)x=0;if(x>1)x=1;V().E(x,Guid.Empty);return true; } catch { return false; } }
  public static bool GetMute() { try { bool m;V().GetMute(out m);return m; } catch { return false; } }
  public static bool SetMute(bool m) { try { V().SetMute(m,Guid.Empty);return true; } catch { return false; } }
  [StructLayout(LayoutKind.Sequential)] public struct MEMORYSTATUSEX {
    public uint dwLength; public uint dwMemoryLoad; public ulong ullTotalPhys; public ulong ullAvailPhys;
    public ulong ullTotalPageFile; public ulong ullAvailPageFile; public ulong ullTotalVirtual; public ulong ullAvailVirtual; public ulong ullAvailExtendedVirtual;
  }
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GlobalMemoryStatusEx(ref MEMORYSTATUSEX s);
  public static long[] Memory() {
    try {
      var s = new MEMORYSTATUSEX(); s.dwLength = (uint)Marshal.SizeOf(typeof(MEMORYSTATUSEX));
      if (!GlobalMemoryStatusEx(ref s)) return null;
      return new long[] { (long)s.ullTotalPhys, (long)(s.ullTotalPhys - s.ullAvailPhys) };
    } catch { return null; }
  }
  public static string Foreground() {
    try { var h=GetForegroundWindow(); uint id; GetWindowThreadProcessId(h,out id); var p=System.Diagnostics.Process.GetProcessById((int)id); return p.ProcessName; } catch { return ""; }
  }
}
'@
try { Add-Type -TypeDefinition $native -Language CSharp -ErrorAction Stop } catch { Emit @{ t='error'; msg=$_.Exception.Message } }

$cpu = $null
try { $cpu = New-Object System.Diagnostics.PerformanceCounter('Processor', '% Processor Time', '_Total'); [void]$cpu.NextValue() } catch { }
$script:netLast = @{}
$script:netAt = Get-Date
function Get-NetworkRates {
  $now = Get-Date; $seconds = [Math]::Max(0.5, ($now - $script:netAt).TotalSeconds)
  $down = 0.0; $up = 0.0; $current = @{}
  try {
    foreach ($ni in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
      if ($ni.NetworkInterfaceType -eq [System.Net.NetworkInformation.NetworkInterfaceType]::Loopback -or $ni.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) { continue }
      $st = $ni.GetIPv4Statistics(); $key = $ni.Id
      $r = [double]$st.BytesReceived; $s = [double]$st.BytesSent; $current[$key] = @($r,$s)
      if ($script:netLast.ContainsKey($key)) {
        $old = $script:netLast[$key]
        $down += [Math]::Max(0, ($r - [double]$old[0]) / $seconds)
        $up += [Math]::Max(0, ($s - [double]$old[1]) / $seconds)
      }
    }
  } catch { }
  $script:netLast = $current; $script:netAt = $now
  return @([Math]::Round($down), [Math]::Round($up))
}
function Get-Cpu {
  if ($cpu) { try { return [Math]::Round($cpu.NextValue(), 1) } catch { } }
  try { return [Math]::Round((Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average, 1) } catch { return $null }
}
# GPU: 本机有上千个 GPU Engine 实例，整表 Get-Counter 一次要 4-8 秒，会把主循环拖死。
# 只缓存 engtype_3D 的实例名（5 分钟刷新），每次读这些实例，约 1 秒，并且 30 秒才采样一次。
$script:gpuCat = $null
$script:gpuNames = @()
$script:gpuNamesAt = [datetime]::MinValue
function Get-Gpu {
  try {
    if (-not $script:gpuCat) { $script:gpuCat = New-Object System.Diagnostics.PerformanceCounterCategory('GPU Engine') }
    if ($script:gpuNames.Count -eq 0 -or ((Get-Date) - $script:gpuNamesAt).TotalMinutes -gt 5) {
      $script:gpuNames = @($script:gpuCat.GetInstanceNames() | Where-Object { $_ -match 'engtype_3D' })
      $script:gpuNamesAt = Get-Date
    }
    if ($script:gpuNames.Count -eq 0) { return $null }
    $sum = 0.0
    foreach ($n in $script:gpuNames) {
      $c = $null
      try {
        $c = New-Object System.Diagnostics.PerformanceCounter('GPU Engine', 'Utilization Percentage', $n, $true)
        $v = $c.NextValue()
        if ($v -gt 0) { $sum += [double]$v }
      } catch { } finally { if ($c) { try { $c.Dispose() } catch { } } }
    }
    return [Math]::Round([Math]::Min(100, $sum), 1)
  } catch { }
  return $null
}
function Get-Battery {
  try {
    $b = Get-CimInstance Win32_Battery -ErrorAction Stop | Select-Object -First 1
    if ($b) {
      $charging = [bool]($b.BatteryStatus -in @(2,6,7,8,9))
      $mins = if ($b.EstimatedRunTime -and $b.EstimatedRunTime -lt 71582788) { [int]$b.EstimatedRunTime } else { $null }
      return @{ present=$true; percent=[int]$b.EstimatedChargeRemaining; charging=$charging; minutes=$mins; status=[int]$b.BatteryStatus }
    }
  } catch { }
  return @{ present=$false; percent=$null; charging=$false; minutes=$null; status=0 }
}
function Get-Brightness {
  try { $b = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction Stop | Select-Object -First 1; if ($b) { return [int]$b.CurrentBrightness } } catch { }
  return $null
}
function Set-Brightness([int]$v) {
  try { $m = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop | Select-Object -First 1; if ($m) { Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{ Timeout=[uint32]0; Brightness=[byte][Math]::Max(0,[Math]::Min(100,$v)) } | Out-Null; return $true } } catch { }
  return $false
}
function Get-Memory {
  # P/Invoke 取内存，比每 2 秒查一次 Win32_OperatingSystem 便宜一个数量级
  try {
    $m = [IslandSystemNative]::Memory()
    if ($m -and $m[0] -gt 0) {
      $total = [double]$m[0]; $used = [double]$m[1]
      return @{ total=[int64]$total; used=[int64]$used; percent=[Math]::Round($used*100/$total,1) }
    }
  } catch { }
  try { $o = Get-CimInstance Win32_OperatingSystem; $total=[double]$o.TotalVisibleMemorySize*1024; $free=[double]$o.FreePhysicalMemory*1024; return @{ total=[int64]$total; used=[int64]($total-$free); percent=[Math]::Round(($total-$free)*100/$total,1) } } catch { return @{ total=0; used=0; percent=$null } }
}
function Get-Temperature {
  try { $t=Get-CimInstance -Namespace root/WMI -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop | Select-Object -First 1; if ($t) { return [Math]::Round(($t.CurrentThermalZoneTemperature/10)-273.15,1) } } catch { }
  return $null
}
function Get-Disk {
  try { $d=[System.IO.DriveInfo]::new([System.IO.Path]::GetPathRoot($PSScriptRoot)); if ($d.IsReady) { return @{ name=$d.Name; total=$d.TotalSize; free=$d.TotalFreeSpace; percent=[Math]::Round(($d.TotalSize-$d.TotalFreeSpace)*100/$d.TotalSize,1) } } } catch { }
  return $null
}

# WinRT Radio access is best-effort and depends on Windows policy/driver support.
$radioReady = $false
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $T_Radio = [Windows.Devices.Radios.Radio, Windows.Devices.Radios, ContentType=WindowsRuntime]
  $T_RadioList = [System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]]
  $T_RadioStatus = [Windows.Devices.Radios.RadioAccessStatus, Windows.Devices.Radios, ContentType=WindowsRuntime]
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.IsGenericMethod })[0]
  $radioReady = $true
} catch { }
function Await-Radio($op, $type) { $task=$asTask.MakeGenericMethod($type).Invoke($null,@($op)); $task.Wait(-1)|Out-Null; $task.Result }
function Get-Radios {
  $result=@()
  if (-not $radioReady) { return $result }
  try { foreach ($r in @(Await-Radio ($T_Radio::GetRadiosAsync()) $T_RadioList)) { $result += @{ kind=[string]$r.Kind; state=[string]$r.State; name=[string]$r.Name } } } catch { }
  return $result
}
function Set-Radio($kind, [bool]$on) {
  if (-not $radioReady) { return $false }
  try {
    foreach ($r in @(Await-Radio ($T_Radio::GetRadiosAsync()) $T_RadioList)) {
      if ([string]$r.Kind -eq $kind) {
        $state = if ($on) { [Windows.Devices.Radios.RadioState]::On } else { [Windows.Devices.Radios.RadioState]::Off }
        $status = Await-Radio ($r.SetStateAsync($state)) $T_RadioStatus
        if ([string]$status -ne 'Allowed') { return $false }
      }
    }
    return $true
  } catch { return $false }
}

$script:lastSeq = [long]-1
$script:lastCmdTicks = [long]-1
$script:panelActive = $false
$script:panelActiveUntil = [datetime]::MinValue
try {
  if (Test-Path $cmdFile) {
    $fi0 = Get-Item -LiteralPath $cmdFile -ErrorAction Stop
    $script:lastCmdTicks = $fi0.LastWriteTimeUtc.Ticks
    $o = (Get-Content -LiteralPath $cmdFile -Raw -Encoding UTF8) | ConvertFrom-Json
    $script:lastSeq = [long]$o.seq
  }
} catch { }
function Check-Command {
  if (-not (Test-Path $cmdFile)) { return $false }
  try {
    $fi = Get-Item -LiteralPath $cmdFile -ErrorAction Stop
    if ($fi.LastWriteTimeUtc.Ticks -eq $script:lastCmdTicks) { return $false }
    $script:lastCmdTicks = $fi.LastWriteTimeUtc.Ticks
    $o = (Get-Content -LiteralPath $cmdFile -Raw -Encoding UTF8 -ErrorAction Stop) | ConvertFrom-Json -ErrorAction Stop
    $seq = [long]$o.seq; if ($seq -le $script:lastSeq) { return $false }; $script:lastSeq = $seq
    switch ([string]$o.a) {
      'panel' {
        $script:panelActive = [bool]$o.active
        $script:panelActiveUntil = if ($script:panelActive) { (Get-Date).AddSeconds(120) } else { [datetime]::MinValue }
        return $script:panelActive
      }
      'volume' { $ok=[IslandSystemNative]::SetVolume([single]$o.v); if (-not $ok) { Emit @{ t='action'; ok=$false; msg='音量接口不可用，请检查默认播放设备' } }; return $true }
      'mute' { $ok=[IslandSystemNative]::SetMute([bool]$o.v); if (-not $ok) { Emit @{ t='action'; ok=$false; msg='系统静音被设备拒绝，请用任务栏音量' } }; return $true }
      'brightness' { $ok = Set-Brightness ([int]$o.v); if (-not $ok) { Emit @{ t='action'; ok=$false; msg='当前显示器不支持亮度接口，请使用显示器或 Windows 设置' } }; return $true }
      'radio' { $ok = Set-Radio ([string]$o.kind) ([bool]$o.v); $script:lastRadios = Get-Radios; if (-not $ok) { Emit @{ t='action'; ok=$false; msg='无线开关被 Windows 策略或驱动拒绝，请使用系统设置' } }; return $true }
      'power' { $scheme=if ($o.v -eq 'saver') {'SCHEME_MIN'} elseif ($o.v -eq 'high') {'SCHEME_MAX'} else {'SCHEME_BALANCED'}; Start-Process powercfg.exe -ArgumentList @('/setactive',$scheme) -WindowStyle Hidden -Wait; return $true }
      'night' { Start-Process explorer.exe -ArgumentList 'ms-settings:nightlight' }
      'wifi-settings' { Start-Process explorer.exe -ArgumentList 'ms-settings:network-wifi' }
      'bluetooth-settings' { Start-Process explorer.exe -ArgumentList 'ms-settings:bluetooth' }
    }
  } catch { }
  return $false
}

Emit @{ t='ready'; pid=$PID }
$hasNative = $true
try { $null = [IslandSystemNative] } catch { $hasNative = $false }
$tick = 0
$lastEmit = [datetime]::MinValue
$lastBatAt = [datetime]::MinValue
$script:lastBat = Get-Battery
$script:lastBrightness = $null
$script:lastRadios = @()
$script:lastDisk = $null
$script:lastTemp = $null
$script:lastGpu = $null
$script:hasActiveInit = $false

while ($true) {
  if (Test-Path $stopFlag) { break }
  $cmdRefresh = Check-Command
  $now = Get-Date
  if ($script:panelActive -and $now -gt $script:panelActiveUntil) { $script:panelActive = $false }

  if ($script:panelActive) {
    if ($cmdRefresh -or ($now - $lastEmit).TotalMilliseconds -ge 1900) {
      $lastEmit = $now
      if (-not $script:hasActiveInit) {
        $script:hasActiveInit = $true
        $script:lastBrightness = Get-Brightness
        $script:lastRadios = Get-Radios
        $script:lastDisk = Get-Disk
        $script:lastTemp = Get-Temperature
      } else {
        switch ($tick % 15) {
          0  { $script:lastGpu = Get-Gpu }
          3  { $script:lastBrightness = Get-Brightness }
          6  { $script:lastRadios = Get-Radios }
          9  { $script:lastBat = Get-Battery; $lastBatAt = $now }
          12 { $script:lastTemp = Get-Temperature; $script:lastDisk = Get-Disk }
        }
      }
      $mem = Get-Memory; $net = Get-NetworkRates
      $fg = ''; $vol = -1.0; $muted = $false
      if ($hasNative) { try { $fg=[IslandSystemNative]::Foreground(); $vol=[IslandSystemNative]::GetVolume(); $muted=[IslandSystemNative]::GetMute() } catch { } }
      Emit @{
        t='system'; ts=$now.ToString('o'); foreground=$fg;
        volume=[Math]::Round($vol,3); muted=$muted; brightness=$script:lastBrightness;
        battery=$script:lastBat; memory=$mem; cpu=(Get-Cpu); gpu=$script:lastGpu; network=@{down=$net[0];up=$net[1]}; disk=$script:lastDisk; temperature=$script:lastTemp; radios=$script:lastRadios
      }
      $tick++
    }
    Start-Sleep -Milliseconds 150
  } else {
    # 空闲态：每 5 秒仅查前台进程名（P/Invoke，微秒级）+ 每 60 秒查一次电池，省掉 90%+ CPU
    if (($now - $lastEmit).TotalMilliseconds -ge 5000) {
      $lastEmit = $now
      if (($now - $lastBatAt).TotalSeconds -ge 60) {
        $lastBatAt = $now
        $script:lastBat = Get-Battery
      }
      $fg = ''
      if ($hasNative) { try { $fg = [IslandSystemNative]::Foreground() } catch { } }
      Emit @{ t='system'; lite=$true; ts=$now.ToString('o'); foreground=$fg; battery=$script:lastBat }
    }
    Start-Sleep -Milliseconds 250
  }
}
