# install.ps1 -- install Super Island for the current user (no admin rights).
# Copies the repository to %LOCALAPPDATA%\SuperIsland and creates a desktop
# shortcut that starts it through 启动灵动岛.vbs.
$ErrorActionPreference = 'Stop'

$here    = Split-Path $PSScriptRoot -Parent
$target  = Join-Path $env:LOCALAPPDATA 'SuperIsland'
$legacy  = Join-Path $env:LOCALAPPDATA 'Island'
$desktop = [Environment]::GetFolderPath('Desktop')

if (-not (Test-Path (Join-Path $here 'runtime-electron\electron.exe'))) {
    throw "runtime-electron is missing. Run scripts\fetch-electron.ps1 first."
}

Write-Host "installing to $target"
if (-not (Test-Path $target)) { New-Item -ItemType Directory -Path $target -Force | Out-Null }

# stop a previous copy (and the legacy %LOCALAPPDATA%\Island install) so files are not in use
$old = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and ($_.CommandLine -like "*$target*" -or $_.CommandLine -like "*$legacy*") }
foreach ($p in $old) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch { } }
Get-CimInstance Win32_Process -Filter "Name='island-art.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -eq (Join-Path $target 'agent\art\dist\island-art.exe') -or $_.ExecutablePath -eq (Join-Path $legacy 'agent\art\dist\island-art.exe') } |
    ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force } catch { } }
if (Test-Path $legacy) { Remove-Item $legacy -Recurse -Force -ErrorAction SilentlyContinue }

robocopy $here $target /E /XD '.bridge' '.userdata' '.tmp' '.cache' '.git' /XF '*.log' /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed with $LASTEXITCODE" }
New-Item -ItemType Directory -Path (Join-Path $target '.bridge') -Force | Out-Null

# optional: install the bundled DSH skin (experimental) when DSH is present
$skinSrc = Join-Path $here 'extras\keynote-skin'
$skinDst = Join-Path $env:LOCALAPPDATA 'DSH-Plugins\keynote-skin'
if ((Test-Path $skinSrc) -and (Test-Path (Join-Path $env:LOCALAPPDATA 'DSH-Plugins'))) {
    if (-not (Test-Path $skinDst)) { New-Item -ItemType Directory -Path $skinDst -Force | Out-Null }
    robocopy $skinSrc $skinDst /E /PURGE /NFL /NDL /NJH /NJS /NP | Out-Null
    Write-Host 'DSH skin copied to DSH-Plugins (experimental)'
}
$sh  = New-Object -ComObject WScript.Shell
$lnk = $sh.CreateShortcut((Join-Path $desktop '超级岛.lnk'))
$lnk.TargetPath       = 'C:\Windows\System32\wscript.exe'
$lnk.Arguments        = '"' + (Join-Path $target '启动灵动岛.vbs') + '"'
$lnk.WorkingDirectory = $target
$lnk.IconLocation     = (Join-Path $target 'assets\island-icon.ico') + ',0'
$lnk.Description      = '超级岛'
$lnk.Save()

Write-Host ''
Write-Host 'Done. Double-click "超级岛" on the desktop.'
Write-Host "Stop it later with $target\停止灵动岛.cmd"
