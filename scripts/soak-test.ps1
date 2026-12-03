# Super Island V6 long-running resource sampler.
# Example: powershell -File scripts\soak-test.ps1 -Hours 24 -IntervalSeconds 60
param([double]$Hours = 24, [int]$IntervalSeconds = 60)
$ErrorActionPreference = 'Continue'
$app = Split-Path $PSScriptRoot -Parent
$bridge = Join-Path $app '.bridge'
if (-not (Test-Path $bridge)) { New-Item -ItemType Directory -Path $bridge -Force | Out-Null }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$csv = Join-Path $bridge "soak-$stamp.csv"
$start = Get-Date
$end = $start.AddHours($Hours)
$first = $null; $last = $null
Write-Host "Sampling Super Island for $Hours hour(s). CSV: $csv"
while ((Get-Date) -lt $end) {
    $now = Get-Date
    $procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $_.CommandLine -and $_.CommandLine -like "*$app*" -and ($_.Name -in @('electron.exe','powershell.exe','island-art.exe'))
    })
    $memory = 0L; $handles = 0; $cpu = 0.0
    foreach ($p in $procs) {
        try { $live = Get-Process -Id $p.ProcessId -ErrorAction Stop; $memory += $live.WorkingSet64; $handles += $live.HandleCount; $cpu += $live.CPU } catch { }
    }
    $bridgeBytes = 0L
    Get-ChildItem -LiteralPath $bridge -File -ErrorAction SilentlyContinue | ForEach-Object { $bridgeBytes += $_.Length }
    $row = [pscustomobject]@{
        Time = $now.ToString('o'); ElapsedMinutes = [Math]::Round(($now-$start).TotalMinutes,2)
        Processes = $procs.Count; WorkingSetMB = [Math]::Round($memory/1MB,2); Handles = $handles
        TotalCpuSeconds = [Math]::Round($cpu,2); BridgeMB = [Math]::Round($bridgeBytes/1MB,2)
    }
    $row | Export-Csv -LiteralPath $csv -NoTypeInformation -Append -Encoding UTF8
    if ($null -eq $first) { $first = $row }
    $last = $row
    Write-Host ($row.Time + ' | ' + $row.Processes + ' processes | ' + $row.WorkingSetMB + ' MB | ' + $row.Handles + ' handles')
    Start-Sleep -Seconds ([Math]::Max(5,$IntervalSeconds))
}
Write-Host 'Soak test finished. Review the CSV for upward memory, handle, CPU or bridge-size trends.'
if ($first -and $last) { Write-Host ("Memory: {0} MB -> {1} MB; handles: {2} -> {3}; bridge: {4} MB -> {5} MB" -f $first.WorkingSetMB,$last.WorkingSetMB,$first.Handles,$last.Handles,$first.BridgeMB,$last.BridgeMB) }
