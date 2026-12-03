# Build the SMTC cover helper with Windows SDK metadata + .NET Framework 4.8.
# No dotnet SDK or admin rights are required. If no Windows SDK is installed,
# ISLAND_ART_WINMD_DIR may point to Microsoft.Windows.SDK.Contracts metadata.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$source = Join-Path $root 'agent\art\Program.cs'
$outDir = Join-Path $root 'agent\art\dist'
$out = Join-Path $outDir 'island-art.exe'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$winmd = @('C:\Program Files (x86)\Windows Kits\10\UnionMetadata\Windows.winmd')
if ($env:ISLAND_ART_WINMD_DIR) {
    $winmd = @('Windows.WinMD', 'Windows.Foundation.FoundationContract.winmd', 'Windows.Foundation.UniversalApiContract.winmd') |
        ForEach-Object { Join-Path $env:ISLAND_ART_WINMD_DIR $_ }
} elseif (-not (Test-Path -LiteralPath $winmd[0])) {
    throw 'Windows SDK UnionMetadata\Windows.winmd not found. Set ISLAND_ART_WINMD_DIR to an extracted Microsoft.Windows.SDK.Contracts ref/netstandard2.0 directory.'
}
$facadeRoot = 'C:\Program Files (x86)\Reference Assemblies\Microsoft\Framework\.NETFramework'
$facade = $null
foreach ($v in @('v4.8.1', 'v4.8', 'v4.7.2', 'v4.7.1', 'v4.7')) {
    $candidate = Join-Path $facadeRoot "$v\Facades\System.Runtime.WindowsRuntime.dll"
    if (Test-Path -LiteralPath $candidate) { $facade = $candidate; break }
}
if (-not $facade) {
    $candidate = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\System.Runtime.WindowsRuntime.dll'
    if (Test-Path -LiteralPath $candidate) { $facade = $candidate }
}
foreach ($required in @($csc, $source) + $winmd) {
    if (-not (Test-Path -LiteralPath $required)) { throw "Missing build prerequisite: $required" }
}
if (-not $facade) { throw 'Missing .NET Framework System.Runtime.WindowsRuntime facade (4.7+).' }
if (-not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }

$winmdRefs = @($winmd | ForEach-Object { "/reference:$_" })
$runtimeFacade = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\System.Runtime.dll'
$args = @(
    '/nologo', '/target:exe', '/platform:x64', '/optimize+',
    "/out:$out", "/reference:$facade", "/reference:$runtimeFacade", '/reference:System.Runtime.Serialization.dll'
) + $winmdRefs + @($source)
& $csc $args
if ($LASTEXITCODE -ne 0) { throw "island-art compilation failed: $LASTEXITCODE" }
Write-Host "built: $out"
