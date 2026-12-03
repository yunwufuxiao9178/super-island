# build-release.ps1 -- zip this folder into a portable release.
# The runtime-electron folder is included when present, so the zip runs anywhere.
param(
    [string]$OutDir = (Join-Path (Split-Path $PSScriptRoot -Parent) 'dist')
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$root = Split-Path $PSScriptRoot -Parent
$name = 'super-island-v6.1.0'
$stage = Join-Path ([System.IO.Path]::GetTempPath()) ('super-island-release-' + [guid]::NewGuid().ToString('N'))
$folder = Join-Path $stage 'super-island'
New-Item -ItemType Directory -Path $folder -Force | Out-Null

# copy everything except local state and git metadata; keep agent/art/dist (the cover helper).
$distDir = Join-Path $root 'dist'
robocopy $root $folder /E /XD '.bridge' '.userdata' '.tmp' '.cache' '.git' $distDir /XF '*.log' /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed with $LASTEXITCODE" }
New-Item -ItemType Directory -Path (Join-Path $folder '.bridge') -Force | Out-Null

if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }
$zip = Join-Path $OutDir ($name + '.zip')
Remove-Item $zip -Force -ErrorAction SilentlyContinue
[System.IO.Compression.ZipFile]::CreateFromDirectory($folder, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $true)
Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue

"release: $zip  ({0:N1} MB)" -f ((Get-Item $zip).Length / 1MB)
