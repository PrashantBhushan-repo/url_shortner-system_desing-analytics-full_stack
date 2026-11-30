# Runs one k6 script against the benchmark stack and keeps its full output on D:.
# Usage (repo root):  powershell -ExecutionPolicy Bypass -File bench\run-k6.ps1 -Script smoke -Stage S [-Label baseline] [-Reset]
param(
  [Parameter(Mandatory)][string]$Script,
  [ValidateSet('S', 'M', 'L')][string]$Stage = 'S',
  [string]$Label = 'run',
  [switch]$Reset,
  [switch]$NoCsv,          # skip the per-request CSV (heavy at thousands of req/s; per-step stats come from summary.json)
  [int]$MaxP95Ms = 1000,   # watchdog p95 limit; raise it only for single-user tests of known-slow requests (T3)
  [string[]]$ExtraEnv = @()
)
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent $PSScriptRoot
$k6 = 'D:\pburls-tools.S5j6iW\k6-v2.3.0-windows-amd64\k6.exe'
if (-not (Test-Path $k6)) { throw "k6 not found at $k6" }
if ($Reset) { & powershell -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'reset.ps1') -Stage $Stage }

# Pre-flight: every bench container must be running and a redirect must work through Nginx. (A Docker restart after the
# laptop slept left Nginx and monitoring stopped once; that run measured nothing but refused connections.)
$need = 'db', 'redis', 'backend', 'worker', 'nginx', 'prometheus', 'grafana', 'alloy'
$running = docker ps --filter 'name=pburls-bench-' --format '{{.Names}}'
$missing = $need | Where-Object { $running -notcontains "pburls-bench-$_-1" }
if ($missing) { throw "Not running: $($missing -join ', '). Start them: docker compose -f compose.bench.yml -f compose.bench-obs.yml --env-file .env.development up -d $($missing -join ' ')" }
$probe = (Get-Content "D:\bench\codes\codes-$Stage.csv" -TotalCount 2)[1].Split(',')[0]
# curl.exe, not Invoke-WebRequest: PowerShell 5 reports a 302 with redirects off as an error with no status.
$status = [int](& curl.exe -s -o NUL -m 10 -w '%{http_code}' "http://127.0.0.1:8080/r/$probe")
if ($status -eq 502) {
  # Nginx keeps the backend's address from when Nginx started; a recreated backend gets a new one. Restart Nginx once.
  'Pre-flight: 502 from Nginx (stale backend address); restarting Nginx'
  docker restart pburls-bench-nginx-1 | Out-Null; Start-Sleep 5
  $status = [int](& curl.exe -s -o NUL -m 10 -w '%{http_code}' "http://127.0.0.1:8080/r/$probe")
}
if ($status -ne 302) { throw "Pre-flight redirect /r/$probe returned $status, expected 302." }
'Pre-flight: all 8 bench containers running; redirect works (302).'

$secret = ((Get-Content 'D:\bench\bench.env') -match '^JWT_SECRET=') -replace '^JWT_SECRET=', ''
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$out = "D:\bench\k6-output\$stamp-$Script-$Stage-$Label"
New-Item -ItemType Directory -Force $out | Out-Null

$envArgs = @('-e', 'BASE_URL=http://127.0.0.1:8080', '-e', "CODES=D:/bench/codes/codes-$Stage.csv", '-e', "BENCH_JWT_SECRET=$secret")
foreach ($e in $ExtraEnv) { $envArgs += @('-e', $e) }

# Also send k6's results to the bench Grafana (compose.bench-obs.yml) when it is running, tagged with this run's id,
# so the "PBUrls · Bench run" dashboard can show exactly this run. Every run's id is in results.csv.
$runId = "$stamp-$Script-$Stage-$Label"
# No per-URL tags ("url", "name"): with a million short codes they would create a million series and crash Grafana.
# Scripts label requests with their own small tags instead (flow, endpoint).
$outArgs = @('--tag', "testid=$runId",
  '--system-tags', 'proto,status,method,group,check,error,error_code,scenario,expected_response')
if (-not $NoCsv) { $outArgs += @('--out', "csv=$out\metrics.csv.gz") }
$grafanaUp = $false
try { $grafanaUp = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 'http://127.0.0.1:3002/api/health').StatusCode -eq 200 } catch {}
if ($grafanaUp) {
  $env:K6_OTEL_EXPORTER_PROTOCOL = 'http/protobuf'
  $env:K6_OTEL_EXPORTER_TYPE = 'http'
  $env:K6_OTEL_HTTP_EXPORTER_ENDPOINT = '127.0.0.1:4328'
  $env:K6_OTEL_HTTP_EXPORTER_URL_PATH = '/api/v1/otlp/v1/metrics'   # straight into the bench Prometheus
  $env:K6_OTEL_HTTP_EXPORTER_INSECURE = 'true'
  $env:K6_OTEL_METRIC_PREFIX = 'k6_'
  $env:K6_OTEL_FLUSH_INTERVAL = '1s'
  $env:K6_OTEL_EXPORT_INTERVAL = '5s'
  $env:K6_OTEL_SERVICE_NAME = 'k6'
  $outArgs += @('--out', 'opentelemetry')
  "Grafana: http://127.0.0.1:3002/d/pburls-bench  (run id: $runId)"
} else { 'Grafana (port 3002) not running: k6 results go to files only.' }
Set-Content -Path "$out\run-id.txt" -Value $runId
@{ script = $Script; stage = $Stage; label = $Label; extraEnv = $ExtraEnv; csv = (-not $NoCsv) } | ConvertTo-Json | Set-Content "$out\run-info.json"

if ($grafanaUp) {
  # Refuse to start if the collector is not delivering fresh data (it stalled once after a Docker VM restart, F25):
  # a run without its graphs can't be used as proof.
  # Retried for up to 30 s: right after a reset the restarted worker reports its first numbers a few seconds later.
  for ($try = 1; $try -le 7; $try++) {
    $fresh = @{}
    foreach ($m in 'container_cpu_usage_seconds_total', 'redis_up', 'pg_up', 'pburls_queue_jobs') {
      try {
        $r = Invoke-RestMethod "http://127.0.0.1:4328/api/v1/query?query=$([uri]::EscapeDataString("time() - max(timestamp($m))"))" -TimeoutSec 5
        $fresh[$m] = [double]$r.data.result[0].value[1]
      } catch { $fresh[$m] = 9999 }
    }
    if (-not ($fresh.GetEnumerator() | Where-Object { $_.Value -gt 30 })) { break }
    Start-Sleep 5
  }
  $stale = $fresh.GetEnumerator() | Where-Object { $_.Value -gt 30 }
  if ($stale) { throw "Monitoring data is stale ($(($stale | ForEach-Object { "$($_.Key) $([int]$_.Value) s old" }) -join ', ')). Restart alloy, then run again." }
  'Monitoring data is fresh (all sources < 30 s old).'
}

# Safety watchdog (user rule: never push far past the limit): runs beside k6 and stops it cleanly through
# k6's control API (--address) when a limit is crossed. See bench\watchdog.ps1 for the limits.
$watch = Start-Process powershell -ArgumentList @('-ExecutionPolicy', 'Bypass', '-File', (Join-Path $PSScriptRoot 'watchdog.ps1'), '-RunId', $runId, '-MaxP95Ms', $MaxP95Ms) `
  -RedirectStandardOutput "$out\watchdog.txt" -WindowStyle Hidden -PassThru

$started = [DateTimeOffset]::Now
& $k6 run @envArgs --address 127.0.0.1:6565 --summary-export "$out\summary.json" @outArgs (Join-Path $PSScriptRoot "k6\$Script.js") 2>&1 |
  ForEach-Object { "$_" } | Tee-Object -FilePath "$out\console.txt"
$code = $LASTEXITCODE
if (-not $watch.HasExited) { $watch.WaitForExit(15000) | Out-Null }
if (Test-Path "$out\safety-stop.txt") { "SAFETY STOP: $(Get-Content "$out\safety-stop.txt")" }
$ended = [DateTimeOffset]::Now
@{ start = $started.ToString('o'); end = $ended.ToString('o') } | ConvertTo-Json | Set-Content "$out\run-window.json"
"k6 exit code: $code; output: $out"

# Marks on the Grafana graphs: the whole run, and each load step. A stepped script prints in setup():
#   BENCH_START <ms>                    when the load starts (loading the short-code list before that takes seconds)
#   BENCH_STEPS <seconds> <rate,rate>   each step's length and target rate
if ($grafanaUp) {
  $mark = Join-Path $PSScriptRoot 'mark.ps1'
  & powershell -ExecutionPolicy Bypass -File $mark -RunId $runId -Kind run -Text "Run $Script ($Label), stage $Stage, k6 exit $code" -At $started.ToString('o') -Until $ended.ToString('o')
  $startLine = Select-String -Path "$out\console.txt" -Pattern 'BENCH_START (\d+)' | Select-Object -First 1
  $stepsLine = Select-String -Path "$out\console.txt" -Pattern 'BENCH_STEPS (\d+) ([\d,]+)' | Select-Object -First 1
  if ($startLine -and $stepsLine) {
    $loadStart = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$startLine.Matches[0].Groups[1].Value).ToLocalTime()
    $len = [int]$stepsLine.Matches[0].Groups[1].Value
    $rates = $stepsLine.Matches[0].Groups[2].Value -split ','
    for ($i = 0; $i -lt $rates.Count; $i++) {
      $at = $loadStart.AddSeconds($i * $len)
      if ($at -le $ended) { & powershell -ExecutionPolicy Bypass -File $mark -RunId $runId -Kind step -Text ("step {0}: {1:N0} req/s" -f ($i + 1), [int]$rates[$i]) -At $at.ToString('o') }
    }
  }
  "Save this run's graphs: powershell -ExecutionPolicy Bypass -File bench\capture-run.ps1 -RunId $runId"
}
