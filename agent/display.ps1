# display.ps1
# Display output control sidecar for the Windows desktop widget.
# Protocol: one JSON object per line on stdin, one JSON object per line on stdout.
# Must run on Windows PowerShell 5.1 (powershell.exe), no modules, no admin rights.

$ErrorActionPreference = 'Stop'
$mutex = New-Object System.Threading.Mutex($false, 'Local\IslandDisplaySidecarV6')
if (-not $mutex.WaitOne(0)) { exit 0 }

$script:Out = $null

function Write-Log {
    param([string]$Message)
    if ($null -eq $Message) { $Message = '' }
    $oneLine = [regex]::Replace($Message, "[\r\n]+", ' ')
    [Console]::Error.WriteLine('[display] ' + $oneLine)
}

function Write-ProtocolObject {
    param($Object)
    $json = ConvertTo-Json -InputObject $Object -Depth 10 -Compress
    if ($null -eq $script:OutPath) {
        $bridge = Join-Path (Split-Path $PSScriptRoot -Parent) '.bridge'
        if (-not (Test-Path $bridge)) { New-Item -ItemType Directory -Path $bridge -Force | Out-Null }
        $script:OutPath = Join-Path $bridge 'display.jsonl'
        $script:Utf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false
        try { [System.IO.File]::WriteAllText($script:OutPath, '', $script:Utf8) } catch { }
    }
    try {
        [System.IO.File]::AppendAllText($script:OutPath, $json + "`n", $script:Utf8)
        $fi = New-Object System.IO.FileInfo($script:OutPath)
        if ($fi.Exists -and $fi.Length -gt 4MB) {
            [System.IO.File]::WriteAllText($script:OutPath, '', $script:Utf8)
        }
    } catch { }
}

$cs = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class DisplayInfo
{
    public int Index;
    public string Gdi;
    public bool Primary;
    public bool Active;
    public int? W;
    public int? H;
    public int? Hz;
    public int? X;
    public int? Y;
    public string Name;
    public uint TargetId;
    public uint SourceId;
    public string OutputTech;
}

public class DisplayState
{
    public string Mode;
    public DisplayInfo[] Displays;
    public int Paths;
}

public static class DisplayControl
{
    private const uint QDC_ALL_PATHS = 0x00000001;
    private const uint DISPLAYCONFIG_PATH_ACTIVE = 0x00000001;
    private const uint INVALID_MODE_IDX = 0xFFFFFFFF;
    private const int ERROR_INSUFFICIENT_BUFFER = 122;

    private const uint SDC_USE_SUPPLIED_DISPLAY_CONFIG = 0x00000020;
    private const uint SDC_SAVE_TO_DATABASE = 0x00000010;
    private const uint SDC_ALLOW_CHANGES = 0x00000040;
    private const uint SDC_APPLY = 0x00000080;

    private const uint DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME = 1;
    private const uint DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME = 2;

    private const uint DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE = 1;
    private const uint DISPLAYCONFIG_MODE_INFO_TYPE_TARGET = 2;

    private static bool layoutChecked = false;
    private static string cachedPrimaryTargetKey = null;
    private static SourceRef cachedPrimarySource = null;

    [StructLayout(LayoutKind.Sequential)]
    private struct LUID
    {
        public uint LowPart;
        public int HighPart;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RATIONAL
    {
        public uint Numerator;
        public uint Denominator;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINTL
    {
        public int x;
        public int y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int left;
        public int top;
        public int right;
        public int bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_2DREGION
    {
        public uint cx;
        public uint cy;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_VIDEO_SIGNAL_INFO
    {
        public ulong pixelRate;
        public RATIONAL hSyncFreq;
        public RATIONAL vSyncFreq;
        public DISPLAYCONFIG_2DREGION activeSize;
        public DISPLAYCONFIG_2DREGION totalSize;
        public uint videoStandard;
        public uint scanLineOrdering;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_TARGET_MODE
    {
        public DISPLAYCONFIG_VIDEO_SIGNAL_INFO targetVideoSignalInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_SOURCE_MODE
    {
        public uint width;
        public uint height;
        public uint pixelFormat;
        public POINTL position;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_DESKTOP_IMAGE_INFO
    {
        public DISPLAYCONFIG_2DREGION PathSourceSize;
        public RECT DesktopImageRegion;
        public RECT DesktopImageClip;
    }

    [StructLayout(LayoutKind.Explicit, Size = 64)]
    private struct DISPLAYCONFIG_MODE_INFO
    {
        [FieldOffset(0)] public uint infoType;
        [FieldOffset(4)] public uint id;
        [FieldOffset(8)] public LUID adapterId;
        [FieldOffset(16)] public DISPLAYCONFIG_TARGET_MODE targetMode;
        [FieldOffset(16)] public DISPLAYCONFIG_SOURCE_MODE sourceMode;
        [FieldOffset(16)] public DISPLAYCONFIG_DESKTOP_IMAGE_INFO desktopImageInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_PATH_SOURCE_INFO
    {
        public LUID adapterId;
        public uint id;
        public uint modeInfoIdx;
        public uint statusFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_PATH_TARGET_INFO
    {
        public LUID adapterId;
        public uint id;
        public uint modeInfoIdx;
        public uint outputTechnology;
        public uint rotation;
        public uint scaling;
        public RATIONAL refreshRate;
        public uint scanLineOrdering;
        public int targetAvailable;
        public uint statusFlags;
    }

    [StructLayout(LayoutKind.Explicit, Size = 72)]
    private struct DISPLAYCONFIG_PATH_INFO
    {
        [FieldOffset(0)] public DISPLAYCONFIG_PATH_SOURCE_INFO sourceInfo;
        [FieldOffset(20)] public DISPLAYCONFIG_PATH_TARGET_INFO targetInfo;
        [FieldOffset(68)] public uint flags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_DEVICE_INFO_HEADER
    {
        public uint type;
        public uint size;
        public LUID adapterId;
        public uint id;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DISPLAYCONFIG_TARGET_DEVICE_NAME
    {
        public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
        public uint flags;
        public uint outputTechnology;
        public ushort edidManufactureId;
        public ushort edidProductCodeId;
        public uint connectorInstance;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)]
        public string monitorFriendlyDeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string monitorDevicePath;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DISPLAYCONFIG_SOURCE_DEVICE_NAME
    {
        public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string viewGdiDeviceName;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct MONITORINFOEX
    {
        public uint cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szDevice;
    }

    private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdc, ref RECT lprcMonitor, IntPtr dwData);

    [DllImport("user32.dll")]
    private static extern int GetDisplayConfigBufferSizes(uint flags, out uint numPathArrayElements, out uint numModeArrayElements);

    [DllImport("user32.dll")]
    private static extern int QueryDisplayConfig(
        uint flags,
        ref uint numPathArrayElements,
        [Out] DISPLAYCONFIG_PATH_INFO[] pathArray,
        ref uint numModeArrayElements,
        [Out] DISPLAYCONFIG_MODE_INFO[] modeArray,
        IntPtr currentTopologyId);

    [DllImport("user32.dll")]
    private static extern int SetDisplayConfig(
        uint numPathArrayElements,
        [In] DISPLAYCONFIG_PATH_INFO[] pathArray,
        uint numModeArrayElements,
        [In] DISPLAYCONFIG_MODE_INFO[] modeArray,
        uint flags);

    [DllImport("user32.dll", EntryPoint = "DisplayConfigGetDeviceInfo")]
    private static extern int DisplayConfigGetDeviceInfoTarget(ref DISPLAYCONFIG_TARGET_DEVICE_NAME deviceName);

    [DllImport("user32.dll", EntryPoint = "DisplayConfigGetDeviceInfo")]
    private static extern int DisplayConfigGetDeviceInfoSource(ref DISPLAYCONFIG_SOURCE_DEVICE_NAME deviceName);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "GetMonitorInfoW", SetLastError = true)]
    private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX lpmi);

    private class SourceRef
    {
        public LUID Adapter;
        public uint Id;
    }

    private class OutputPlan
    {
        public int PathIndex;
        public DISPLAYCONFIG_PATH_INFO Path;
        public SourceRef Source;
        public bool IsPrimary;
        public int OrigX;
    }

    private class SourcePlan
    {
        public SourceRef Source;
        public string Key;
        public int Width;
        public int Height;
        public int X;
        public int Y;
        public int MinX;
        public bool IsPrimary;
        public List<OutputPlan> Outputs = new List<OutputPlan>();
    }

    public static void EnsureLayout()
    {
        if (layoutChecked) { return; }
        if (Marshal.SizeOf(typeof(DISPLAYCONFIG_PATH_INFO)) != 72)
        {
            throw new Exception("DISPLAYCONFIG_PATH_INFO layout is " + Marshal.SizeOf(typeof(DISPLAYCONFIG_PATH_INFO)) + " bytes, expected 72");
        }
        if (Marshal.SizeOf(typeof(DISPLAYCONFIG_MODE_INFO)) != 64)
        {
            throw new Exception("DISPLAYCONFIG_MODE_INFO layout is " + Marshal.SizeOf(typeof(DISPLAYCONFIG_MODE_INFO)) + " bytes, expected 64");
        }
        if (Marshal.SizeOf(typeof(DISPLAYCONFIG_TARGET_DEVICE_NAME)) != 420)
        {
            throw new Exception("DISPLAYCONFIG_TARGET_DEVICE_NAME layout is " + Marshal.SizeOf(typeof(DISPLAYCONFIG_TARGET_DEVICE_NAME)) + " bytes, expected 420");
        }
        if (Marshal.SizeOf(typeof(DISPLAYCONFIG_SOURCE_DEVICE_NAME)) != 84)
        {
            throw new Exception("DISPLAYCONFIG_SOURCE_DEVICE_NAME layout is " + Marshal.SizeOf(typeof(DISPLAYCONFIG_SOURCE_DEVICE_NAME)) + " bytes, expected 84");
        }
        layoutChecked = true;
    }

    public static DisplayState GetState()
    {
        EnsureLayout();

        DISPLAYCONFIG_PATH_INFO[] paths;
        DISPLAYCONFIG_MODE_INFO[] modes;
        int result = QueryAll(out paths, out modes);
        if (result != 0)
        {
            throw new Exception("QueryDisplayConfig failed: " + FormatError(result));
        }

        string primaryGdi = GetPrimaryGdiName();
        if (primaryGdi == null)
        {
            primaryGdi = "\\\\.\\DISPLAY1";
        }

        List<int> active = new List<int>();
        for (int i = 0; i < paths.Length; i++)
        {
            if ((paths[i].flags & DISPLAYCONFIG_PATH_ACTIVE) != 0)
            {
                active.Add(i);
            }
        }

        EnsurePrimaryIdentity(paths, active, primaryGdi);

        DisplayState state = new DisplayState();
        state.Paths = paths.Length;
        state.Displays = BuildDisplays(paths, modes, active);
        state.Mode = DetectMode(paths, active, state.Displays);
        return state;
    }

    public static bool SetMode(string requested, out string actualMode, out string error)
    {
        actualMode = null;
        error = null;
        EnsureLayout();

        string wanted = (requested == null) ? "" : requested.Trim().ToLowerInvariant();
        if (wanted != "extend" && wanted != "clone" && wanted != "external" && wanted != "internal")
        {
            error = "invalid mode: " + requested;
            return false;
        }

        try
        {
            DisplayState current = GetState();
            if (current.Mode == wanted)
            {
                actualMode = current.Mode;
                return true;
            }
        }
        catch (Exception)
        {
            // A read failure is not fatal here; the explicit query below reports the real error.
        }

        DISPLAYCONFIG_PATH_INFO[] allPaths;
        DISPLAYCONFIG_MODE_INFO[] allModes;
        int queryResult = QueryAll(out allPaths, out allModes);
        if (queryResult != 0)
        {
            error = "QueryDisplayConfig failed: " + FormatError(queryResult);
            return false;
        }

        List<int> active = new List<int>();
        for (int i = 0; i < allPaths.Length; i++)
        {
            if ((allPaths[i].flags & DISPLAYCONFIG_PATH_ACTIVE) != 0)
            {
                active.Add(i);
            }
        }
        if (active.Count == 0)
        {
            error = "no active display paths";
            return false;
        }

        List<OutputPlan> available = BuildAvailablePlans(allPaths, allModes, active);
        if (available.Count == 0)
        {
            error = "no available display target";
            return false;
        }

        int primaryPlan = -1;
        for (int i = 0; i < available.Count; i++)
        {
            if (available[i].IsPrimary)
            {
                primaryPlan = i;
                break;
            }
        }
        if (primaryPlan < 0)
        {
            error = "primary display target is not available";
            return false;
        }

        List<OutputPlan> plans = new List<OutputPlan>();
        if (wanted == "internal")
        {
            plans.Add(available[primaryPlan]);
        }
        else if (wanted == "external")
        {
            for (int i = 0; i < available.Count; i++)
            {
                if (i != primaryPlan)
                {
                    plans.Add(available[i]);
                }
            }
            if (plans.Count == 0)
            {
                error = "no external display to keep";
                return false;
            }
        }
        else
        {
            for (int i = 0; i < available.Count; i++)
            {
                plans.Add(available[i]);
            }
        }

        SourceRef primarySource = cachedPrimarySource;
        if (primarySource == null || IsZeroLuid(primarySource.Adapter))
        {
            primarySource = GetSource(available[primaryPlan].Path.sourceInfo);
        }

        List<SourceRef> candidates = CollectSources(allPaths, available[primaryPlan].Path.sourceInfo);

        if (wanted == "clone")
        {
            SourceRef master = primarySource;
            if (IsZeroLuid(master.Adapter))
            {
                master = GetSource(available[primaryPlan].Path.sourceInfo);
            }
            for (int i = 0; i < plans.Count; i++)
            {
                plans[i].Source = master;
            }
        }
        else if (wanted == "internal")
        {
            if (!IsZeroLuid(primarySource.Adapter))
            {
                plans[0].Source = primarySource;
            }
            else
            {
                plans[0].Source = GetSource(plans[0].Path.sourceInfo);
            }
        }
        else
        {
            HashSet<string> used = new HashSet<string>();
            if (wanted == "external")
            {
                used.Add(SourceKey(primarySource));
            }

            plans.Sort(ComparePlans);
            for (int i = 0; i < plans.Count; i++)
            {
                LUID targetAdapter = plans[i].Path.targetInfo.adapterId;
                SourceRef current = GetSource(plans[i].Path.sourceInfo);
                bool usable = !IsZeroLuid(current.Adapter) && !used.Contains(SourceKey(current));
                if (wanted == "external" && SameSource(current, primarySource))
                {
                    usable = false;
                }
                if (plans[i].IsPrimary && SameLuid(targetAdapter, primarySource.Adapter) && !used.Contains(SourceKey(primarySource)))
                {
                    plans[i].Source = primarySource;
                }
                else if (usable)
                {
                    plans[i].Source = current;
                }
                else
                {
                    plans[i].Source = NextSource(candidates, used, wanted == "external" ? primarySource : null, targetAdapter);
                }
                if (plans[i].Source == null)
                {
                    error = "no free display source available";
                    return false;
                }
                used.Add(SourceKey(plans[i].Source));
            }
        }

        List<SourcePlan> groups = BuildSourceGroups(plans, allModes);
        List<DISPLAYCONFIG_MODE_INFO> outModes = new List<DISPLAYCONFIG_MODE_INFO>();
        List<DISPLAYCONFIG_PATH_INFO> outPaths = new List<DISPLAYCONFIG_PATH_INFO>();
        BuildOutputConfig(plans, groups, allModes, outPaths, outModes);

        for (int i = 0; i < active.Count; i++)
        {
            bool kept = false;
            for (int j = 0; j < plans.Count; j++)
            {
                if (plans[j].PathIndex == active[i])
                {
                    kept = true;
                    break;
                }
            }
            if (!kept)
            {
                DISPLAYCONFIG_PATH_INFO disabled = allPaths[active[i]];
                disabled.flags = disabled.flags & ~DISPLAYCONFIG_PATH_ACTIVE;
                disabled.sourceInfo.modeInfoIdx = INVALID_MODE_IDX;
                disabled.targetInfo.modeInfoIdx = INVALID_MODE_IDX;
                outPaths.Add(disabled);
            }
        }

        uint setFlags = SDC_APPLY | SDC_USE_SUPPLIED_DISPLAY_CONFIG | SDC_SAVE_TO_DATABASE | SDC_ALLOW_CHANGES;
        int setResult = SetDisplayConfig(
            (uint)outPaths.Count,
            outPaths.ToArray(),
            (uint)outModes.Count,
            outModes.ToArray(),
            setFlags);

        if (setResult != 0)
        {
            error = "SetDisplayConfig failed: " + FormatError(setResult);
            return false;
        }

        try
        {
            DisplayState actual = GetState();
            actualMode = actual.Mode;
        }
        catch (Exception ex)
        {
            error = "SetDisplayConfig succeeded but verification failed: " + ex.Message;
            return false;
        }

        return true;
    }

    private static void EnsurePrimaryIdentity(DISPLAYCONFIG_PATH_INFO[] paths, List<int> active, string primaryGdi)
    {
        if (cachedPrimaryTargetKey != null)
        {
            // 缓存的主屏目标必须仍然在线，否则重算（拔掉主屏 / 换主屏后不重启侧车也不会错乱）
            bool present = false;
            for (int i = 0; i < active.Count; i++)
            {
                if (TargetKey(paths[active[i]].targetInfo) == cachedPrimaryTargetKey)
                {
                    present = true;
                    break;
                }
            }
            if (present)
            {
                return;
            }
            cachedPrimaryTargetKey = null;
            cachedPrimarySource = null;
        }

        int chosen = -1;
        if (primaryGdi != null)
        {
            for (int i = 0; i < active.Count; i++)
            {
                if (string.Equals(GetSourceGdi(paths[active[i]].sourceInfo), primaryGdi, StringComparison.OrdinalIgnoreCase))
                {
                    chosen = active[i];
                    break;
                }
            }
        }
        if (chosen < 0 && active.Count > 0)
        {
            chosen = active[0];
        }
        if (chosen >= 0)
        {
            cachedPrimaryTargetKey = TargetKey(paths[chosen].targetInfo);
            cachedPrimarySource = GetSource(paths[chosen].sourceInfo);
        }
    }

    private static List<OutputPlan> BuildAvailablePlans(
        DISPLAYCONFIG_PATH_INFO[] allPaths,
        DISPLAYCONFIG_MODE_INFO[] allModes,
        List<int> active)
    {
        Dictionary<string, int> bestIndex = new Dictionary<string, int>();
        Dictionary<string, int> bestScore = new Dictionary<string, int>();

        for (int i = 0; i < allPaths.Length; i++)
        {
            DISPLAYCONFIG_PATH_TARGET_INFO target = allPaths[i].targetInfo;
            if (IsZeroLuid(target.adapterId) || target.id == INVALID_MODE_IDX)
            {
                continue;
            }
            if (target.targetAvailable == 0)
            {
                continue;
            }

            int targetModeIdx = (int)target.modeInfoIdx;
            bool targetModeValid = targetModeIdx >= 0
                && targetModeIdx < allModes.Length
                && allModes[targetModeIdx].infoType == DISPLAYCONFIG_MODE_INFO_TYPE_TARGET;
            if (!targetModeValid && FindTargetMode(allModes, target) < 0)
            {
                continue;
            }

            int score = 0;
            if ((allPaths[i].flags & DISPLAYCONFIG_PATH_ACTIVE) != 0)
            {
                score += 1000;
            }

            string targetKey = TargetKey(target);
            if (cachedPrimaryTargetKey != null
                && targetKey == cachedPrimaryTargetKey
                && cachedPrimarySource != null
                && SameSource(GetSource(allPaths[i].sourceInfo), cachedPrimarySource))
            {
                score += 200;
            }

            if (targetModeValid)
            {
                score += 100;
            }

            int sourceModeIdx = (int)allPaths[i].sourceInfo.modeInfoIdx;
            if (sourceModeIdx >= 0
                && sourceModeIdx < allModes.Length
                && allModes[sourceModeIdx].infoType == DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE)
            {
                score += 50;
            }

            if (allPaths[i].sourceInfo.id != INVALID_MODE_IDX && !IsZeroLuid(allPaths[i].sourceInfo.adapterId))
            {
                score += 10;
            }

            if (!bestScore.ContainsKey(targetKey) || score > bestScore[targetKey])
            {
                bestScore[targetKey] = score;
                bestIndex[targetKey] = i;
            }
        }

        List<OutputPlan> plans = new List<OutputPlan>();
        foreach (KeyValuePair<string, int> pair in bestIndex)
        {
            OutputPlan plan = MakePlan(pair.Value, allPaths, allModes);
            plan.IsPrimary = cachedPrimaryTargetKey != null
                && TargetKey(allPaths[pair.Value].targetInfo) == cachedPrimaryTargetKey;
            plans.Add(plan);
        }
        plans.Sort(ComparePlans);
        return plans;
    }

    private static OutputPlan MakePlan(int pathIndex, DISPLAYCONFIG_PATH_INFO[] allPaths, DISPLAYCONFIG_MODE_INFO[] allModes)
    {
        OutputPlan plan = new OutputPlan();
        plan.PathIndex = pathIndex;
        plan.Path = allPaths[pathIndex];
        int sourceModeIdx = FindSourceMode(allModes, plan.Path.sourceInfo);
        if (sourceModeIdx >= 0)
        {
            plan.OrigX = (int)allModes[sourceModeIdx].sourceMode.position.x;
        }
        else
        {
            plan.OrigX = 0;
        }
        return plan;
    }

    private static string TargetKey(DISPLAYCONFIG_PATH_TARGET_INFO target)
    {
        return target.adapterId.HighPart.ToString()
            + ":" + target.adapterId.LowPart.ToString()
            + ":" + target.id.ToString();
    }

    private static DisplayInfo[] BuildDisplays(
        DISPLAYCONFIG_PATH_INFO[] paths,
        DISPLAYCONFIG_MODE_INFO[] modes,
        List<int> active)
    {
        List<DisplayInfo> list = new List<DisplayInfo>();
        Dictionary<string, string> gdiCache = new Dictionary<string, string>();

        for (int a = 0; a < active.Count; a++)
        {
            int i = active[a];
            DISPLAYCONFIG_PATH_INFO path = paths[i];
            DisplayInfo display = new DisplayInfo();

            display.Active = true;
            display.TargetId = path.targetInfo.id;
            display.SourceId = path.sourceInfo.id;

            string srcKey = SourceKey(GetSource(path.sourceInfo));
            if (!gdiCache.ContainsKey(srcKey))
            {
                gdiCache[srcKey] = GetSourceGdi(path.sourceInfo);
            }
            display.Gdi = gdiCache[srcKey];
            display.Primary = cachedPrimaryTargetKey != null
                && TargetKey(path.targetInfo) == cachedPrimaryTargetKey;

            uint tech;
            display.Name = GetTargetName(path.targetInfo, out tech);
            display.OutputTech = OutputTechName(tech);

            int smIdx = (int)path.sourceInfo.modeInfoIdx;
            if (smIdx >= 0 && smIdx < modes.Length && modes[smIdx].infoType == DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE)
            {
                display.W = (int)modes[smIdx].sourceMode.width;
                display.H = (int)modes[smIdx].sourceMode.height;
                display.X = modes[smIdx].sourceMode.position.x;
                display.Y = modes[smIdx].sourceMode.position.y;
            }

            int tmIdx = (int)path.targetInfo.modeInfoIdx;
            if (tmIdx >= 0 && tmIdx < modes.Length && modes[tmIdx].infoType == DISPLAYCONFIG_MODE_INFO_TYPE_TARGET)
            {
                DISPLAYCONFIG_VIDEO_SIGNAL_INFO signal = modes[tmIdx].targetMode.targetVideoSignalInfo;
                if (signal.vSyncFreq.Denominator != 0)
                {
                    display.Hz = (int)Math.Round((double)signal.vSyncFreq.Numerator / (double)signal.vSyncFreq.Denominator);
                }
                else if (path.targetInfo.refreshRate.Denominator != 0)
                {
                    display.Hz = (int)Math.Round((double)path.targetInfo.refreshRate.Numerator / (double)path.targetInfo.refreshRate.Denominator);
                }

                if (!display.W.HasValue || !display.H.HasValue)
                {
                    display.W = (int)signal.activeSize.cx;
                    display.H = (int)signal.activeSize.cy;
                }
            }

            list.Add(display);
        }

        list.Sort(CompareDisplay);
        for (int i = 0; i < list.Count; i++)
        {
            list[i].Index = i;
        }
        return list.ToArray();
    }

    private static string DetectMode(DISPLAYCONFIG_PATH_INFO[] paths, List<int> active, DisplayInfo[] displays)
    {
        if (active.Count == 0)
        {
            return "unknown";
        }
        if (active.Count == 1)
        {
            if (displays.Length == 1 && displays[0].Primary)
            {
                return "internal";
            }
            return "external";
        }

        Dictionary<string, int> sourceCounts = new Dictionary<string, int>();
        for (int i = 0; i < active.Count; i++)
        {
            string key = SourceKey(GetSource(paths[active[i]].sourceInfo));
            if (!sourceCounts.ContainsKey(key))
            {
                sourceCounts[key] = 0;
            }
            sourceCounts[key] = sourceCounts[key] + 1;
        }

        foreach (KeyValuePair<string, int> pair in sourceCounts)
        {
            if (pair.Value > 1)
            {
                return "clone";
            }
        }
        return "extend";
    }

    private static List<SourcePlan> BuildSourceGroups(List<OutputPlan> plans, DISPLAYCONFIG_MODE_INFO[] allModes)
    {
        Dictionary<string, SourcePlan> dict = new Dictionary<string, SourcePlan>();
        for (int i = 0; i < plans.Count; i++)
        {
            string key = SourceKey(plans[i].Source);
            if (!dict.ContainsKey(key))
            {
                SourcePlan group = new SourcePlan();
                group.Source = plans[i].Source;
                group.Key = key;
                group.IsPrimary = plans[i].IsPrimary;
                group.MinX = plans[i].OrigX;
                dict[key] = group;
            }
            dict[key].Outputs.Add(plans[i]);
        }

        foreach (KeyValuePair<string, SourcePlan> pair in dict)
        {
            SourcePlan group = pair.Value;
            bool originalSource = false;
            for (int i = 0; i < group.Outputs.Count; i++)
            {
                if (SameSource(GetSource(group.Outputs[i].Path.sourceInfo), group.Source))
                {
                    originalSource = true;
                    break;
                }
            }

            int width = 0;
            int height = 0;
            int sourceModeIdx = FindSourceMode(allModes, group.Source);
            if (originalSource && sourceModeIdx >= 0)
            {
                width = (int)allModes[sourceModeIdx].sourceMode.width;
                height = (int)allModes[sourceModeIdx].sourceMode.height;
            }

            if (width <= 0 || height <= 0)
            {
                for (int i = 0; i < group.Outputs.Count; i++)
                {
                    int targetModeIdx = FindTargetMode(allModes, group.Outputs[i].Path.targetInfo);
                    if (targetModeIdx >= 0)
                    {
                        width = (int)allModes[targetModeIdx].targetMode.targetVideoSignalInfo.activeSize.cx;
                        height = (int)allModes[targetModeIdx].targetMode.targetVideoSignalInfo.activeSize.cy;
                        break;
                    }
                }
            }
            if (width <= 0 || height <= 0)
            {
                width = 1920;
                height = 1080;
            }

            group.Width = width;
            group.Height = height;
        }

        List<SourcePlan> groups = new List<SourcePlan>();
        foreach (KeyValuePair<string, SourcePlan> pair in dict)
        {
            groups.Add(pair.Value);
        }
        groups.Sort(CompareSourcePlans);

        int cursorX = 0;
        for (int i = 0; i < groups.Count; i++)
        {
            groups[i].X = cursorX;
            groups[i].Y = 0;
            cursorX += groups[i].Width;
        }
        return groups;
    }

    private static void BuildOutputConfig(
        List<OutputPlan> plans,
        List<SourcePlan> groups,
        DISPLAYCONFIG_MODE_INFO[] allModes,
        List<DISPLAYCONFIG_PATH_INFO> outPaths,
        List<DISPLAYCONFIG_MODE_INFO> outModes)
    {
        Dictionary<string, SourcePlan> groupByKey = new Dictionary<string, SourcePlan>();
        Dictionary<string, int> sourceModeIndex = new Dictionary<string, int>();
        for (int i = 0; i < groups.Count; i++)
        {
            groupByKey[groups[i].Key] = groups[i];

            DISPLAYCONFIG_MODE_INFO sourceMode = new DISPLAYCONFIG_MODE_INFO();
            int originalIdx = FindSourceMode(allModes, groups[i].Source);
            if (originalIdx >= 0)
            {
                sourceMode = allModes[originalIdx];
            }
            sourceMode.infoType = DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE;
            sourceMode.id = groups[i].Source.Id;
            sourceMode.adapterId = groups[i].Source.Adapter;
            sourceMode.sourceMode.width = (uint)groups[i].Width;
            sourceMode.sourceMode.height = (uint)groups[i].Height;
            if (sourceMode.sourceMode.pixelFormat == 0)
            {
                sourceMode.sourceMode.pixelFormat = 4;
            }
            sourceMode.sourceMode.position.x = groups[i].X;
            sourceMode.sourceMode.position.y = groups[i].Y;

            sourceModeIndex[groups[i].Key] = outModes.Count;
            outModes.Add(sourceMode);
        }

        for (int i = 0; i < plans.Count; i++)
        {
            OutputPlan plan = plans[i];
            SourcePlan group = groupByKey[SourceKey(plan.Source)];

            DISPLAYCONFIG_MODE_INFO targetMode = new DISPLAYCONFIG_MODE_INFO();
            int originalTargetIdx = (int)plan.Path.targetInfo.modeInfoIdx;
            bool originalValid = originalTargetIdx >= 0
                && originalTargetIdx < allModes.Length
                && allModes[originalTargetIdx].infoType == DISPLAYCONFIG_MODE_INFO_TYPE_TARGET
                && SameLuid(allModes[originalTargetIdx].adapterId, plan.Path.targetInfo.adapterId)
                && allModes[originalTargetIdx].id == plan.Path.targetInfo.id;

            int chosenTargetIdx = -1;
            if (originalValid)
            {
                DISPLAYCONFIG_2DREGION size = allModes[originalTargetIdx].targetMode.targetVideoSignalInfo.activeSize;
                if (size.cx == group.Width && size.cy == group.Height)
                {
                    chosenTargetIdx = originalTargetIdx;
                }
            }
            if (chosenTargetIdx < 0)
            {
                chosenTargetIdx = FindTargetModeForSize(allModes, plan.Path.targetInfo, group.Width, group.Height);
            }

            if (chosenTargetIdx >= 0)
            {
                targetMode = allModes[chosenTargetIdx];
            }
            else if (originalValid)
            {
                targetMode = AdjustTargetMode(allModes[originalTargetIdx], group.Width, group.Height);
            }
            else
            {
                targetMode.infoType = DISPLAYCONFIG_MODE_INFO_TYPE_TARGET;
                targetMode.id = plan.Path.targetInfo.id;
                targetMode.adapterId = plan.Path.targetInfo.adapterId;
            }

            targetMode.infoType = DISPLAYCONFIG_MODE_INFO_TYPE_TARGET;
            targetMode.id = plan.Path.targetInfo.id;
            targetMode.adapterId = plan.Path.targetInfo.adapterId;

            int targetModeIndex = outModes.Count;
            outModes.Add(targetMode);

            DISPLAYCONFIG_PATH_INFO output = plan.Path;
            output.flags = output.flags | DISPLAYCONFIG_PATH_ACTIVE;
            output.sourceInfo.adapterId = plan.Source.Adapter;
            output.sourceInfo.id = plan.Source.Id;
            output.sourceInfo.modeInfoIdx = (uint)sourceModeIndex[group.Key];
            output.sourceInfo.statusFlags = 0;
            output.targetInfo.modeInfoIdx = (uint)targetModeIndex;
            outPaths.Add(output);
        }
    }

    private static DISPLAYCONFIG_MODE_INFO AdjustTargetMode(DISPLAYCONFIG_MODE_INFO mode, int width, int height)
    {
        mode.targetMode.targetVideoSignalInfo.activeSize.cx = (uint)width;
        mode.targetMode.targetVideoSignalInfo.activeSize.cy = (uint)height;
        if (mode.targetMode.targetVideoSignalInfo.totalSize.cx < (uint)width)
        {
            mode.targetMode.targetVideoSignalInfo.totalSize.cx = (uint)width;
        }
        if (mode.targetMode.targetVideoSignalInfo.totalSize.cy < (uint)height)
        {
            mode.targetMode.targetVideoSignalInfo.totalSize.cy = (uint)height;
        }
        return mode;
    }

    private static int FindSourceMode(DISPLAYCONFIG_MODE_INFO[] modes, DISPLAYCONFIG_PATH_SOURCE_INFO source)
    {
        for (int i = 0; i < modes.Length; i++)
        {
            if (modes[i].infoType == DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE
                && SameLuid(modes[i].adapterId, source.adapterId)
                && modes[i].id == source.id)
            {
                return i;
            }
        }
        return -1;
    }

    private static int FindSourceMode(DISPLAYCONFIG_MODE_INFO[] modes, SourceRef source)
    {
        for (int i = 0; i < modes.Length; i++)
        {
            if (modes[i].infoType == DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE
                && SameLuid(modes[i].adapterId, source.Adapter)
                && modes[i].id == source.Id)
            {
                return i;
            }
        }
        return -1;
    }

    private static int FindTargetMode(DISPLAYCONFIG_MODE_INFO[] modes, DISPLAYCONFIG_PATH_TARGET_INFO target)
    {
        for (int i = 0; i < modes.Length; i++)
        {
            if (modes[i].infoType == DISPLAYCONFIG_MODE_INFO_TYPE_TARGET
                && SameLuid(modes[i].adapterId, target.adapterId)
                && modes[i].id == target.id)
            {
                return i;
            }
        }
        return -1;
    }

    private static int FindTargetModeForSize(DISPLAYCONFIG_MODE_INFO[] modes, DISPLAYCONFIG_PATH_TARGET_INFO target, int width, int height)
    {
        for (int i = 0; i < modes.Length; i++)
        {
            if (modes[i].infoType != DISPLAYCONFIG_MODE_INFO_TYPE_TARGET)
            {
                continue;
            }
            if (!SameLuid(modes[i].adapterId, target.adapterId) || modes[i].id != target.id)
            {
                continue;
            }
            DISPLAYCONFIG_2DREGION size = modes[i].targetMode.targetVideoSignalInfo.activeSize;
            if (size.cx == (uint)width && size.cy == (uint)height)
            {
                return i;
            }
        }
        return -1;
    }

    private static List<SourceRef> CollectSources(DISPLAYCONFIG_PATH_INFO[] paths, DISPLAYCONFIG_PATH_SOURCE_INFO fallback)
    {
        List<SourceRef> list = new List<SourceRef>();
        HashSet<string> seen = new HashSet<string>();
        for (int i = 0; i < paths.Length; i++)
        {
            AddSourceCandidate(paths[i].sourceInfo, list, seen);
        }
        AddSourceCandidate(fallback, list, seen);

        if (list.Count == 0)
        {
            SourceRef only = GetSource(fallback);
            list.Add(only);
            seen.Add(SourceKey(only));
        }

        LUID adapter = list[0].Adapter;
        for (uint id = 0; id < 8; id++)
        {
            SourceRef candidate = new SourceRef();
            candidate.Adapter = adapter;
            candidate.Id = id;
            string key = SourceKey(candidate);
            if (!seen.Contains(key))
            {
                list.Add(candidate);
                seen.Add(key);
            }
        }

        list.Sort(CompareSources);
        return list;
    }

    private static void AddSourceCandidate(DISPLAYCONFIG_PATH_SOURCE_INFO source, List<SourceRef> list, HashSet<string> seen)
    {
        if (IsZeroLuid(source.adapterId) || source.id == INVALID_MODE_IDX)
        {
            return;
        }
        SourceRef candidate = GetSource(source);
        string key = SourceKey(candidate);
        if (!seen.Contains(key))
        {
            list.Add(candidate);
            seen.Add(key);
        }
    }

    private static SourceRef NextSource(List<SourceRef> candidates, HashSet<string> used, SourceRef exclude, LUID adapter)
    {
        for (int i = 0; i < candidates.Count; i++)
        {
            if (!SameLuid(candidates[i].Adapter, adapter))
            {
                continue;
            }
            if (exclude != null && SameSource(candidates[i], exclude))
            {
                continue;
            }
            if (!used.Contains(SourceKey(candidates[i])))
            {
                return candidates[i];
            }
        }

        for (uint id = 0; id < 32; id++)
        {
            SourceRef candidate = new SourceRef();
            candidate.Adapter = adapter;
            candidate.Id = id;
            if (exclude != null && SameSource(candidate, exclude))
            {
                continue;
            }
            if (!used.Contains(SourceKey(candidate)))
            {
                return candidate;
            }
        }
        return null;
    }

    private static SourceRef GetSource(DISPLAYCONFIG_PATH_SOURCE_INFO source)
    {
        SourceRef result = new SourceRef();
        result.Adapter = source.adapterId;
        result.Id = source.id;
        return result;
    }

    private static bool SameSource(SourceRef a, SourceRef b)
    {
        if (a == null || b == null)
        {
            return false;
        }
        return SameLuid(a.Adapter, b.Adapter) && a.Id == b.Id;
    }

    private static bool SameLuid(LUID a, LUID b)
    {
        return a.LowPart == b.LowPart && a.HighPart == b.HighPart;
    }

    private static bool IsZeroLuid(LUID value)
    {
        return value.LowPart == 0 && value.HighPart == 0;
    }

    private static string SourceKey(SourceRef source)
    {
        return source.Adapter.HighPart.ToString() + ":" + source.Adapter.LowPart.ToString() + ":" + source.Id.ToString();
    }

    private static int ComparePlans(OutputPlan a, OutputPlan b)
    {
        if (a.IsPrimary != b.IsPrimary)
        {
            return a.IsPrimary ? -1 : 1;
        }
        if (a.OrigX != b.OrigX)
        {
            return a.OrigX.CompareTo(b.OrigX);
        }
        return a.Path.targetInfo.id.CompareTo(b.Path.targetInfo.id);
    }

    private static int CompareSourcePlans(SourcePlan a, SourcePlan b)
    {
        if (a.IsPrimary != b.IsPrimary)
        {
            return a.IsPrimary ? -1 : 1;
        }
        if (a.MinX != b.MinX)
        {
            return a.MinX.CompareTo(b.MinX);
        }
        return a.Source.Id.CompareTo(b.Source.Id);
    }

    private static int CompareSources(SourceRef a, SourceRef b)
    {
        int cmp = a.Adapter.LowPart.CompareTo(b.Adapter.LowPart);
        if (cmp != 0) { return cmp; }
        cmp = a.Adapter.HighPart.CompareTo(b.Adapter.HighPart);
        if (cmp != 0) { return cmp; }
        return a.Id.CompareTo(b.Id);
    }

    private static int CompareDisplay(DisplayInfo a, DisplayInfo b)
    {
        if (a.Primary != b.Primary)
        {
            return a.Primary ? -1 : 1;
        }
        int ax = a.X.HasValue ? a.X.Value : 0;
        int bx = b.X.HasValue ? b.X.Value : 0;
        if (ax != bx) { return ax.CompareTo(bx); }
        int ay = a.Y.HasValue ? a.Y.Value : 0;
        int by = b.Y.HasValue ? b.Y.Value : 0;
        if (ay != by) { return ay.CompareTo(by); }
        return a.TargetId.CompareTo(b.TargetId);
    }

    private static string GetPrimaryGdiName()
    {
        string primary = null;
        string first = null;

        MonitorEnumProc callback = delegate(IntPtr hMonitor, IntPtr hdc, ref RECT rect, IntPtr data)
        {
            MONITORINFOEX info = new MONITORINFOEX();
            info.cbSize = (uint)Marshal.SizeOf(typeof(MONITORINFOEX));
            if (GetMonitorInfo(hMonitor, ref info))
            {
                if (first == null)
                {
                    first = info.szDevice;
                }
                if ((info.dwFlags & 1) != 0)
                {
                    primary = info.szDevice;
                    return false;
                }
            }
            return true;
        };

        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, callback, IntPtr.Zero);
        GC.KeepAlive(callback);

        if (primary != null)
        {
            return primary;
        }
        return first;
    }

    private static string GetSourceGdi(DISPLAYCONFIG_PATH_SOURCE_INFO source)
    {
        DISPLAYCONFIG_SOURCE_DEVICE_NAME info = new DISPLAYCONFIG_SOURCE_DEVICE_NAME();
        info.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
        info.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_SOURCE_DEVICE_NAME));
        info.header.adapterId = source.adapterId;
        info.header.id = source.id;
        info.viewGdiDeviceName = "";

        int result = DisplayConfigGetDeviceInfoSource(ref info);
        if (result == 0)
        {
            return CleanString(info.viewGdiDeviceName);
        }
        return null;
    }

    private static string GetTargetName(DISPLAYCONFIG_PATH_TARGET_INFO target, out uint outputTechnology)
    {
        outputTechnology = target.outputTechnology;

        DISPLAYCONFIG_TARGET_DEVICE_NAME info = new DISPLAYCONFIG_TARGET_DEVICE_NAME();
        info.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
        info.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_TARGET_DEVICE_NAME));
        info.header.adapterId = target.adapterId;
        info.header.id = target.id;
        info.monitorFriendlyDeviceName = "";
        info.monitorDevicePath = "";

        int result = DisplayConfigGetDeviceInfoTarget(ref info);
        if (result == 0)
        {
            outputTechnology = info.outputTechnology;
            return CleanString(info.monitorFriendlyDeviceName);
        }
        return null;
    }

    private static string CleanString(string value)
    {
        if (value == null)
        {
            return null;
        }
        value = value.Trim(new char[] { '\0', ' ' });
        if (value.Length == 0)
        {
            return null;
        }
        return value;
    }

    private static string OutputTechName(uint technology)
    {
        switch (technology)
        {
            case 0: return "VGA";
            case 1: return "SVIDEO";
            case 2: return "Composite";
            case 3: return "Component";
            case 4: return "DVI";
            case 5: return "HDMI";
            case 6: return "LVDS";
            case 8: return "D_JPN";
            case 9: return "SDI";
            case 10: return "DP";
            case 11: return "eDP";
            case 12: return "UDI";
            case 13: return "UDI";
            case 14: return "SDTV";
            case 15: return "Miracast";
            case 16: return "Indirect";
            case 0x80000000: return "Internal";
            default: return "Unknown(" + technology.ToString() + ")";
        }
    }

    private static int QueryAll(out DISPLAYCONFIG_PATH_INFO[] paths, out DISPLAYCONFIG_MODE_INFO[] modes)
    {
        paths = null;
        modes = null;

        for (int attempt = 0; attempt < 4; attempt++)
        {
            uint pathCount;
            uint modeCount;
            int result = GetDisplayConfigBufferSizes(QDC_ALL_PATHS, out pathCount, out modeCount);
            if (result != 0)
            {
                return result;
            }

            DISPLAYCONFIG_PATH_INFO[] pathArray = new DISPLAYCONFIG_PATH_INFO[pathCount];
            DISPLAYCONFIG_MODE_INFO[] modeArray = new DISPLAYCONFIG_MODE_INFO[modeCount];
            uint actualPaths = pathCount;
            uint actualModes = modeCount;

            result = QueryDisplayConfig(
                QDC_ALL_PATHS,
                ref actualPaths,
                pathArray,
                ref actualModes,
                modeArray,
                IntPtr.Zero);

            if (result == 0)
            {
                if (actualPaths < pathCount)
                {
                    Array.Resize(ref pathArray, (int)actualPaths);
                }
                if (actualModes < modeCount)
                {
                    Array.Resize(ref modeArray, (int)actualModes);
                }
                paths = pathArray;
                modes = modeArray;
                return 0;
            }

            if (result != ERROR_INSUFFICIENT_BUFFER)
            {
                return result;
            }
        }

        return ERROR_INSUFFICIENT_BUFFER;
    }

    private static string FormatError(int code)
    {
        string name;
        switch (code)
        {
            case 5: name = "ERROR_ACCESS_DENIED"; break;
            case 31: name = "ERROR_GEN_FAILURE"; break;
            case 87: name = "ERROR_INVALID_PARAMETER"; break;
            case 122: name = "ERROR_INSUFFICIENT_BUFFER"; break;
            case 1168: name = "ERROR_NOT_FOUND"; break;
            case 5023: name = "ERROR_NO_SUCH_DEVICE"; break;
            default: name = "WIN32_ERROR"; break;
        }
        return code.ToString() + " (" + name + ")";
    }
}
'@

function ConvertTo-StateObject {
    param($State)

    $displays = @()
    foreach ($d in $State.Displays) {
        $w = $null
        $h = $null
        $hz = $null
        $x = $null
        $y = $null
        if ($null -ne $d.W) { $w = [int]$d.W }
        if ($null -ne $d.H) { $h = [int]$d.H }
        if ($null -ne $d.Hz) { $hz = [int]$d.Hz }
        if ($null -ne $d.X) { $x = [int]$d.X }
        if ($null -ne $d.Y) { $y = [int]$d.Y }

        $gdi = $null
        if (-not [string]::IsNullOrEmpty([string]$d.Gdi)) { $gdi = [string]$d.Gdi }

        $name = $null
        if (-not [string]::IsNullOrEmpty([string]$d.Name)) { $name = [string]$d.Name }

        $displays += [ordered]@{
            index = [int]$d.Index
            gdi = $gdi
            primary = [bool]$d.Primary
            active = [bool]$d.Active
            w = $w
            h = $h
            hz = $hz
            x = $x
            y = $y
            name = $name
            targetId = [uint32]$d.TargetId
            sourceId = [uint32]$d.SourceId
            outputTech = [string]$d.OutputTech
        }
    }

    return [ordered]@{
        mode = [string]$State.Mode
        displays = $displays
        paths = [int]$State.Paths
    }
}

function Get-StateSignature {
    param($State)

    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append([string]$State.Mode)
    [void]$sb.Append('|')
    [void]$sb.Append([int]$State.Displays.Length)
    foreach ($d in $State.Displays) {
        [void]$sb.Append('|')
        [void]$sb.Append([uint32]$d.TargetId)
        [void]$sb.Append(':')
        if ($null -ne $d.W) { [void]$sb.Append([int]$d.W) }
        [void]$sb.Append('x')
        if ($null -ne $d.H) { [void]$sb.Append([int]$d.H) }
        [void]$sb.Append(':')
        [void]$sb.Append([uint32]$d.SourceId)
        [void]$sb.Append(':')
        [void]$sb.Append([bool]$d.Primary)
        [void]$sb.Append(':')
        if ($null -ne $d.X) { [void]$sb.Append([int]$d.X) }
        [void]$sb.Append(',')
        if ($null -ne $d.Y) { [void]$sb.Append([int]$d.Y) }
    }
    return $sb.ToString()
}

function Send-StatePayload {
    param(
        [string]$Type,
        $Id,
        $State
    )

    $stateObj = ConvertTo-StateObject $State
    if ($Type -eq 'list') {
        $payload = [ordered]@{ id = $Id; t = 'list'; ok = $true }
    }
    else {
        $payload = [ordered]@{ t = $Type }
    }
    foreach ($key in $stateObj.Keys) {
        $payload[$key] = $stateObj[$key]
    }
    Write-ProtocolObject $payload
}

function Invoke-Poll {
    try {
        $state = [DisplayControl]::GetState()
        $signature = Get-StateSignature $state

        if ($signature -eq $script:LastRawSignature) {
            $script:StableCount = $script:StableCount + 1
        }
        else {
            $script:LastRawSignature = $signature
            $script:StableCount = 1
        }

        if ($script:StableCount -ge 2 -and $signature -ne $script:LastEventSignature) {
            $script:LastEventSignature = $signature
            Send-StatePayload -Type 'change' -Id $null -State $state
        }
    }
    catch {
        Write-Log ('poll: ' + $_.Exception.Message)
    }
}

function Invoke-Line {
    param([string]$Line)

    $cmd = $null
    try {
        $cmd = ConvertFrom-Json -InputObject $Line
    }
    catch {
        Write-Log ('invalid json: ' + $_.Exception.Message)
        return
    }
    if ($null -eq $cmd) { return }

    $id = $null
    $idProp = $cmd.PSObject.Properties['id']
    if ($null -ne $idProp) { $id = $idProp.Value }

    $command = $null
    $cProp = $cmd.PSObject.Properties['c']
    if ($null -ne $cProp) { $command = [string]$cProp.Value }

    switch ($command) {
        'ping' {
            Write-ProtocolObject ([ordered]@{ id = $id; t = 'ping'; ok = $true })
        }
        'list' {
            try {
                $state = [DisplayControl]::GetState()
                Send-StatePayload -Type 'list' -Id $id -State $state
            }
            catch {
                Write-ProtocolObject ([ordered]@{
                    id = $id
                    t = 'list'
                    ok = $false
                    error = [string]$_.Exception.Message
                })
            }
        }
        'setMode' {
            $mode = $null
            $mProp = $cmd.PSObject.Properties['mode']
            if ($null -ne $mProp) { $mode = $mProp.Value }

            $actualMode = ''
            $errorText = ''
            $ok = $false
            try {
                $ok = [DisplayControl]::SetMode([string]$mode, [ref]$actualMode, [ref]$errorText)
            }
            catch {
                $ok = $false
                $errorText = [string]$_.Exception.Message
            }

            if ($ok) {
                Write-ProtocolObject ([ordered]@{
                    id = $id
                    t = 'setMode'
                    ok = $true
                    mode = [string]$actualMode
                })
            }
            else {
                Write-ProtocolObject ([ordered]@{
                    id = $id
                    t = 'setMode'
                    ok = $false
                    error = [string]$errorText
                })
            }
        }
        default {
            Write-ProtocolObject ([ordered]@{
                id = $id
                t = 'error'
                ok = $false
                error = 'unknown command: ' + [string]$command
            })
        }
    }
}

# --- startup -----------------------------------------------------------------

try {
    [Console]::InputEncoding = New-Object System.Text.UTF8Encoding -ArgumentList $false
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding -ArgumentList $false
}
catch {
    # Input is ASCII JSON; the default encoding is acceptable.
}

try {
    Add-Type -TypeDefinition $cs -Language CSharp -ErrorAction Stop
    [void][DisplayControl]::EnsureLayout()
}
catch {
    Write-Log ('Add-Type failed: ' + $_.Exception.Message)
    exit 1
}

try {
    $state = [DisplayControl]::GetState()
}
catch {
    Write-Log ('startup state failed: ' + $_.Exception.Message)
    exit 1
}

try {
    Send-StatePayload -Type 'ready' -Id $null -State $state
}
catch {
    Write-Log ('ready failed: ' + $_.Exception.Message)
    exit 1
}

$script:LastRawSignature = Get-StateSignature $state
$script:LastEventSignature = $script:LastRawSignature
$script:StableCount = 1

$bridgeDir = Join-Path (Split-Path $PSScriptRoot -Parent) '.bridge'
if (-not (Test-Path $bridgeDir)) { New-Item -ItemType Directory -Path $bridgeDir -Force | Out-Null }
$cmdFile = Join-Path $bridgeDir 'display-cmd.json'
$script:LastCmdStamp = [datetime]::MinValue
try {
    if (Test-Path $cmdFile) { $script:LastCmdStamp = (Get-Item -LiteralPath $cmdFile -ErrorAction Stop).LastWriteTimeUtc }
} catch { }
$pollWatch = [System.Diagnostics.Stopwatch]::StartNew()
$nextPollMs = 3000
$nextHeartbeatMs = 10000

$stopFlag = Join-Path $bridgeDir 'stop.flag'
while ($true) {
    if (Test-Path $stopFlag) { break }
    try {
        if (Test-Path $cmdFile) {
            $fi = Get-Item -LiteralPath $cmdFile -ErrorAction Stop
            if ($fi.LastWriteTimeUtc -ne $script:LastCmdStamp) {
                $script:LastCmdStamp = $fi.LastWriteTimeUtc
                $raw = Get-Content -LiteralPath $cmdFile -Raw -Encoding UTF8 -ErrorAction Stop
                if ($raw -and $raw.Trim().Length -gt 1) {
                    try { Invoke-Line -Line $raw } catch { Write-Log ('command failed: ' + $_.Exception.Message) }
                }
            }
        }
    }
    catch { }

    if ($pollWatch.ElapsedMilliseconds -ge $nextPollMs) {
        $nextPollMs = $pollWatch.ElapsedMilliseconds + 3000
        try { Invoke-Poll } catch { Write-Log ('poll failed: ' + $_.Exception.Message) }
    }
    if ($pollWatch.ElapsedMilliseconds -ge $nextHeartbeatMs) {
        $nextHeartbeatMs = $pollWatch.ElapsedMilliseconds + 10000
        Write-ProtocolObject @{ t = 'ping'; ts = (Get-Date).ToString('o') }
    }
    Start-Sleep -Milliseconds 100
}

exit 0
