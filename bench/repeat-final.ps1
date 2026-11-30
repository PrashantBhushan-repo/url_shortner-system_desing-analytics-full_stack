# Final measurements: every key test 3 times on the final code (C8-C16, one backend, profile P, stage M data),
# each run after a reset and with the watchdog on. The median of the 3 runs goes into the report's results summary.
# Writes D:\bench\repeat-final-<stamp>.log (one line per run: test, run number, run id, RAM free, power).
# Usage (repo root): powershell -ExecutionPolicy Bypass -File bench\repeat-final.ps1 [-Runs 3] [-Only t1,t4]
param([int]$Runs = 3, [string[]]$Only = @())
$ErrorActionPreference = 'Continue'
# With -File, "-Only t5,t3" arrives as one string: split it.
$Only = @($Only | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo
$log = "D:\bench\repeat-final-$(Get-Date -Format yyyyMMdd-HHmmss).log"
$tests = @(
  @{ key = 't1'; script = 't1-redirect';        args = @('-NoCsv') },
  @{ key = 't4'; script = 't4-create-link';     args = @('-NoCsv') },
  @{ key = 't8'; script = 't8-mixed';           args = @('-NoCsv', '-MaxP95Ms', '3000') },
  @{ key = 't5'; script = 't5-mylinks-load';    args = @('-NoCsv', '-MaxP95Ms', '30000', '-ExtraEnv', 'QUERY=?page=1&pageSize=10') },
  @{ key = 't3'; script = 't3-analytics-single'; args = @('-NoCsv', '-MaxP95Ms', '130000') }
)
foreach ($t in $tests) {
  if ($Only.Count -and $Only -notcontains $t.key) { continue }
  for ($r = 1; $r -le $Runs; $r++) {
    $os = Get-CimInstance Win32_OperatingSystem
    $ram = '{0:N1}' -f ($os.FreePhysicalMemory / 1MB)
    $mains = (Get-CimInstance -Namespace root\wmi -ClassName BatteryStatus | Select-Object -First 1).PowerOnline
    $label = "final-r$r"
    $before = Get-Date
    $out = & powershell -ExecutionPolicy Bypass -File bench\run-k6.ps1 -Script $t.script -Stage M -Label $label -Reset @($t.args) 2>&1 | ForEach-Object { "$_" }
    $runLine = $out | Select-String 'k6 exit code' | Select-Object -Last 1
    $stop = $out | Select-String 'SAFETY STOP' | Select-Object -Last 1
    $standby = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-Kernel-Power'; StartTime = $before } -ErrorAction SilentlyContinue | Where-Object { $_.Id -in 506, 507 }).Count
    $line = "{0} {1} run {2}: {3} | RAM free {4} GB, on mains {5}, standby events {6} | {7}" -f (Get-Date -Format s), $t.key, $r, $runLine, $ram, $mains, $standby, $stop
    Add-Content -Path $log -Value $line
    $line
  }
}
"done; log: $log"
