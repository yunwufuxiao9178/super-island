# appicon.ps1 -- extract the shell icon for an AppUserModelId (AUMID) and save it as PNG.
# Usage: powershell.exe -NoProfile -ExecutionPolicy Bypass -File appicon.ps1 -Aumid "<id>" -Out "<png>"
# Exit codes: 0 ok, 2 AUMID not found in shell:AppsFolder, 3 no icon, 4 unexpected error.
param(
    [Parameter(Mandatory = $true)][string]$Aumid,
    [Parameter(Mandatory = $true)][string]$Out
)
$ErrorActionPreference = 'Stop'
$code = 4
try {
    Add-Type -AssemblyName System.Drawing
    if (-not ('IslandAppIcon' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct IslandAppIconInfo {
    public IntPtr hIcon;
    public int iIcon;
    public uint dwAttributes;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szDisplayName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 80)] public string szTypeName;
}
public static class IslandAppIcon {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern int SHParseDisplayName(string pszName, IntPtr pbc, out IntPtr ppidl, uint sfgaoIn, out uint psfgaoOut);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr SHGetFileInfo(IntPtr pidl, uint dwFileAttributes, ref IslandAppIconInfo psfi, uint cbFileInfo, uint uFlags);
    [DllImport("shell32.dll")]
    public static extern void ILFree(IntPtr pidl);
    [DllImport("user32.dll")]
    public static extern bool DestroyIcon(IntPtr hIcon);
}
'@
    }
    $pidl = [IntPtr]::Zero
    $attrs = [uint32]0
    $hr = [IslandAppIcon]::SHParseDisplayName(('shell:AppsFolder\' + $Aumid), [IntPtr]::Zero, [ref]$pidl, 0, [ref]$attrs)
    if ($hr -ne 0 -or $pidl -eq [IntPtr]::Zero) { $code = 2 }
    else {
        try {
            $fi = New-Object IslandAppIconInfo
            $size = [System.Runtime.InteropServices.Marshal]::SizeOf($fi)
            $ok = [IslandAppIcon]::SHGetFileInfo($pidl, 0, [ref]$fi, [uint32]$size, 0x108)
            if ($ok -eq [IntPtr]::Zero -or $fi.hIcon -eq [IntPtr]::Zero) { $code = 3 }
            else {
                try {
                    $icon = [System.Drawing.Icon]::FromHandle($fi.hIcon)
                    $bmp = $icon.ToBitmap()
                    $dir = Split-Path -Parent $Out
                    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
                    $tmp = $Out + '.tmp'
                    $bmp.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
                    Move-Item -LiteralPath $tmp -Destination $Out -Force
                    $bmp.Dispose()
                    $code = 0
                } finally {
                    [IslandAppIcon]::DestroyIcon($fi.hIcon) | Out-Null
                }
            }
        } finally {
            [IslandAppIcon]::ILFree($pidl)
        }
    }
} catch { $code = 4 }
exit $code
