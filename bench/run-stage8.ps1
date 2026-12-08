# Stage 8 (report section 7): measures C18-C22 one step at a time on the same image.
# Each step recreates backend, worker and Nginx with that step's settings (BENCH_* variables read by
# compose.bench.yml; C22 adds compose.bench-roles.yml), then runs its tests with a reset before each run.
# Writes D:\bench\stage8-<stamp>.log: one line per run (step, test, run id, RAM free, power, safety stop).
# Usage (repo root): powershell -ExecutionPolicy Bypass -File bench\run-stage8.ps1 [-Only B0,C18] [-Runs 1] [-MinFreeGb 3]
param([string[]]$Only = @(), [int]$Runs = 1, [double]$MinFreeGb = 3.0)
$ErrorActionPreference = 'Continue'
$Only = @($Only | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo
$log = "D:\bench\stage8-$(Get-Date -Format yyyyMMdd-HHmmss).log"

$off = @{ BENCH_REDIRECT_FAST_PATH = 'false'; BENCH_REDIRECT_MEMORY_CACHE_MAX = '0'; BENCH_REDIRECT_LIMIT_AT_EDGE = 'false'
          BENCH_NGINX_REDIRECT_LIMIT = 'off'; BENCH_ANALYTICS_CACHE_TTL = '0' }
function With($base, $extra) { $h = @{}; foreach ($k in $base.Keys) { $h[$k] = $base[$k] }; foreach ($k in $extra.Keys) { $h[$k] = $extra[$k] }; $h }
$c18 = With $off @{ BENCH_REDIRECT_FAST_PATH = 'true' }
$c19 = With $c18 @{ BENCH_REDIRECT_MEMORY_CACHE_MAX = '10000' }
$c20 = With $c19 @{ BENCH_REDIRECT_LIMIT_AT_EDGE = 'true'; BENCH_NGINX_REDIRECT_LIMIT = 'on' }
$c21 = With $c20 @{ BENCH_ANALYTICS_CACHE_TTL = '30' }

$t1 = @{ key = 't1'; script = 't1-redirect'; args = @('-NoCsv') }
$t8 = @{ key = 't8'; script = 't8-mixed'; args = @('-NoCsv', '-MaxP95Ms', '3000') }
$t3 = @{ key = 't3'; script = 't3-analytics-single'; args = @('-NoCsv', '-MaxP95Ms', '130000') }
$steps = @(
  @{ name = 'B0';  env = $off; roles = $false; tests = @($t1, $t8) },
  @{ name = 'C18'; env = $c18; roles = $false; tests = @($t1, $t8) },
  @{ name = 'C19'; env = $c19; roles = $false; tests = @($t1, $t8) },
  @{ name = 'C20'; env = $c20; roles = $false; tests = @($t1, $t8) },
  @{ name = 'C21'; env = $c21; roles = $false; tests = @($t8, $t3) },
  @{ name = 'C22'; env = $c21; roles = $true;  tests = @($t1, $t8) }
)

function Get-FreeGb { [math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB, 1) }
$allKeys = $off.Keys
foreach ($step in $steps) {
  if ($Only.Count -and $Only -notcontains $step.name) { continue }
  foreach ($k in $allKeys) { Set-Item "Env:$k" $step.env[$k] }
  $files = @('-f', 'compose.bench.yml', '-f', 'compose.bench-obs.yml')
  if ($step.roles) { $files += @('-f', 'compose.bench-roles.yml') }
  # Everything up (monitoring too: run-k6.ps1 refuses to run without it), then this step's settings applied.
  # db too: C22 changes its CPU limit, and going back from C22 must restore it. Data is in the volume.
  & docker compose @files --env-file .env.development up -d 2>&1 | Select-Object -Last 1
  & docker compose @files --env-file .env.development up -d --force-recreate db backend worker nginx 2>&1 | Select-Object -Last 1
  Start-Sleep 20
  docker restart pburls-bench-alloy-1 | Out-Null   # fresh scrape targets after the recreate
  $layout = "backend {0} CPU, db {1} CPU" -f ((docker inspect pburls-bench-backend-1 --format '{{.HostConfig.NanoCpus}}') / 1e9), ((docker inspect pburls-bench-db-1 --format '{{.HostConfig.NanoCpus}}') / 1e9)
  $settings = ($allKeys | Sort-Object | ForEach-Object { "$_=$($step.env[$_])" }) -join ' '
  Add-Content $log "$(Get-Date -Format s) step $($step.name): $layout, roles $($step.roles); $settings"
  foreach ($t in $step.tests) {
    for ($r = 1; $r -le $Runs; $r++) {
      # Rule: never measure while Windows is short of memory (a stall invalidated runs before, F25/F27).
      wsl -d docker-desktop -u root -e sh -c "sync; echo 3 > /proc/sys/vm/drop_caches"
      $free = Get-FreeGb
      if ($free -lt $MinFreeGb) {
        $line = "$(Get-Date -Format s) STOPPED before $($step.name) $($t.key) run ${r}: only $free GB RAM free (need $MinFreeGb)"
        Add-Content $log $line; $line; exit 2
      }
      $mains = (Get-CimInstance -Namespace root\wmi -ClassName BatteryStatus | Select-Object -First 1).PowerOnline
      $before = Get-Date
      $label = "s8-$($step.name.ToLower())-r$r"
      $out = & powershell -ExecutionPolicy Bypass -File bench\run-k6.ps1 -Script $t.script -Stage M -Label $label -Reset @($t.args) 2>&1 | ForEach-Object { "$_" }
      $runLine = $out | Select-String 'k6 exit code' | Select-Object -Last 1
      $stop = $out | Select-String 'SAFETY STOP' | Select-Object -Last 1
      $standby = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-Kernel-Power'; StartTime = $before } -ErrorAction SilentlyContinue | Where-Object { $_.Id -in 506, 507 }).Count
      $line = "{0} {1} {2} run {3}: {4} | RAM free {5} GB, on mains {6}, standby events {7} | {8}" -f (Get-Date -Format s), $step.name, $t.key, $r, $runLine, $free, $mains, $standby, $stop
      Add-Content $log $line
      $line
    }
  }
}
foreach ($k in $allKeys) { Remove-Item "Env:$k" -ErrorAction SilentlyContinue }
"done; log: $log"
