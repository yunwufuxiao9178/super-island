# fetch-electron.ps1 -- download the Electron runtime used by launch.ps1.
# Downloads Electron for win32-x64 from the npmmirror mirror and unpacks it into
# <repo>\runtime-electron, keeping only the zh-CN / en-US / zh-TW language packs.
param(
    [string]$Version = '44.7.0',
    [string]$Mirror  = 'https://npmmirror.com/mirrors/electron/'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$dest = Join-Path $root 'runtime-electron'

if (Test-Path (Join-Path $dest 'electron.exe')) {
    Write-Host "runtime-electron already present ($dest) - nothing to do."
    exit 0
}

$url = ($Mirror.TrimEnd('/') + '/' + $Version + '/electron-v' + $Version + '-win32-x64.zip')
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('electron-v' + $Version + '.zip')

Write-Host "downloading $url"
$ProgressPreference = 'SilentlyContinue'
Invoke-WebRequest -Uri $url -OutFile $tmp -UseBasicParsing

$stage = Join-Path ([System.IO.Path]::GetTempPath()) ('electron-v' + $Version + '-x64')
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
Write-Host "extracting to $stage"
Expand-Archive -LiteralPath $tmp -DestinationPath $stage -Force

if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
Move-Item -LiteralPath $stage -Destination $dest
Remove-Item $tmp -Force -ErrorAction SilentlyContinue

# keep the runtime small: three locales, no Chromium license blob
$locales = Join-Path $dest 'locales'
if (Test-Path $locales) {
    Get-ChildItem $locales -File |
        Where-Object { $_.Name -notin @('zh-CN.pak', 'en-US.pak', 'zh-TW.pak') } |
        Remove-Item -Force
}
Remove-Item (Join-Path $dest 'LICENSES.chromium.html') -Force -ErrorAction SilentlyContinue

Write-Host ''
Write-Host "Electron $Version ready at $dest"
Write-Host 'Now double-click 启动灵动岛.vbs (or run start-island.cmd).'
