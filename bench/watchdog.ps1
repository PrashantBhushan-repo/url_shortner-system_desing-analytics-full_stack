# Safety stop for load tests: never push the system far past its limit.
# Every 5 s it reads the bench Prometheus; if any limit below is crossed for 2 checks in a row, it stops k6
# (the step that crossed the limit is the "first failing step") and writes the reason to the run folder and a Grafana mark.
# Usage (started by run-k6.ps1 alongside k6, or by hand): powershell -File bench\watchdog.ps1 -RunId <id>
param(
  [Parameter(Mandatory)][string]$RunId,
  [double]$MaxFailPct = 1,          # failed requests, % over the last 30 s
  [double]$MaxP95Ms = 1000,         # k6 p95 over the last 30 s
  [double]$MaxRedisMemPct = 80,     # Redis memory, % of maxmemory (queued clicks live there; noeviction = writes fail when full)
  [int]$MaxQueueWaiting = 100000,   # click jobs waiting for the worker
  [double]$MaxContainerMemPct = 90  # any app container's memory, % of its limit
)
$ErrorActionPreference = 'Continue'
$prom = 'http://127.0.0.1:4328/api/v1/query'
function Get-Value($q) {
  try {
    $r = Invoke-RestMethod "$prom`?query=$([uri]::EscapeDataString($q))" -TimeoutSec 4
    if ($r.data.result.Count -gt 0) { return [double]$r.data.result[0].value[1] }
  } catch {}
  return $null
}
$t = "testid=`"$RunId`""
$checks = @(
  @{ name = 'failed requests %'; limit = $MaxFailPct; q = "100 * sum(rate(k6_http_req_failed_total{$t,condition=`"nonzero`"}[30s])) / sum(rate(k6_http_reqs_total{$t}[30s]))" },
  @{ name = 'p95 ms'; limit = $MaxP95Ms; q = "histogram_quantile(0.95, sum by(le)(rate(k6_http_req_duration_milliseconds_bucket{$t}[30s])))" },
  @{ name = 'Redis memory % of maxmemory'; limit = $MaxRedisMemPct; q = '100 * max(redis_memory_used_bytes) / max(redis_memory_max_bytes)' },
  @{ name = 'click jobs waiting'; limit = $MaxQueueWaiting; q = 'sum(pburls_queue_jobs{queue="click-queue",state="waiting"})' },
  @{ name = 'container memory % of limit (max)'; limit = $MaxContainerMemPct; q = '100 * max(max by(container)(container_memory_working_set_bytes{container=~"backend|redirect|worker|db|redis|nginx"}) / on(container) max by(container)(container_spec_memory_limit_bytes{container=~"backend|redirect|worker|db|redis|nginx"} > 0))' }
)
$strikes = @{}
"watchdog on $RunId"
# Started just before k6: wait up to 2 minutes for it to appear (loading the short-code list takes a few seconds).
for ($i = 0; $i -lt 120 -and -not (Get-Process k6 -ErrorAction SilentlyContinue); $i++) { Start-Sleep 1 }
while ($true) {
  $k6 = Get-Process k6 -ErrorAction SilentlyContinue
  if (-not $k6) { 'k6 finished; watchdog exits'; break }
  foreach ($c in $checks) {
    $v = Get-Value $c.q
    if ($null -ne $v -and -not [double]::IsNaN($v) -and $v -gt $c.limit) { $strikes[$c.name] = 1 + [int]$strikes[$c.name] } else { $strikes[$c.name] = 0 }
    if ($strikes[$c.name] -ge 2) {
      $msg = "Safety stop: $($c.name) = $([Math]::Round($v, 1)) (limit $($c.limit))"
      $msg
      $dir = Join-Path 'D:\bench\k6-output' $RunId
      Set-Content -Path (Join-Path $dir 'safety-stop.txt') -Value "$(Get-Date -Format o) $msg"
      & powershell -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'mark.ps1') -RunId $RunId -Kind key -Text $msg
      # Clean stop through k6's own control API (localhost:6565): k6 ends the test and still writes summary.json,
      # so the per-step numbers stay exact. Forced kill only if that fails.
      try {
        Invoke-RestMethod -Method Patch -Uri 'http://127.0.0.1:6565/v1/status' -ContentType 'application/json' `
          -Body '{"data":{"type":"status","id":"default","attributes":{"stopped":true}}}' -TimeoutSec 5 | Out-Null
        'k6 asked to stop (clean)'
      } catch { "clean stop failed ($($_.Exception.Message)); killing k6"; $k6 | Stop-Process -Force }
      break
    }
  }
  if (-not (Get-Process k6 -ErrorAction SilentlyContinue)) { break }
  Start-Sleep 5
}
