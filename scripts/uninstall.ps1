# uninstall.ps1 -- remove a copy installed by scripts/install.ps1.
$ErrorActionPreference = 'Continue'
chcp 65001 > $null

$target = Join-Path $env:LOCALAPPDATA 'SuperIsland'
$legacy = Join-Path $env:LOCALAPPDATA 'Island'
$desktop = [Environment]::GetFolderPath('Desktop')
$startup = [Environment]::GetFolderPath('Startup')

if (-not (Test-Path $target) -and -not (Test-Path $legacy)) {
    Write-Host '没有找到已安装的超级岛。'
    exit
}

$ok = Read-Host '将停止并删除已安装的超级岛，继续？(y/N)'
if ($ok -notmatch '^[yY]') { exit }

Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and ($_.CommandLine -like "*$target*" -or $_.CommandLine -like "*$legacy*") -and $_.Name -in @('electron.exe', 'powershell.exe') } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-CimInstance Win32_Process -Filter "Name='island-art.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -eq (Join-Path $target 'agent\art\dist\island-art.exe') -or $_.ExecutablePath -eq (Join-Path $legacy 'agent\art\dist\island-art.exe') } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

Remove-Item $target -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item $legacy -Recurse -Force -ErrorAction SilentlyContinue
foreach ($lnk in @((Join-Path $desktop '超级岛.lnk'), (Join-Path $startup '超级岛.lnk'), (Join-Path $desktop '灵动岛.lnk'))) {
    Remove-Item $lnk -Force -ErrorAction SilentlyContinue
}
Write-Host '已删除。'
