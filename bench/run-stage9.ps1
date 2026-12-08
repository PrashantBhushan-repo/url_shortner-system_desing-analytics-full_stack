# Stage 9 (report section 7): what each redirect cache layer is worth. Option B: one T1 ramp per layer.
#   L0  Redis link cache OFF, memory cache OFF  -> every redirect reads PostgreSQL
#   L1  Redis link cache ON,  memory cache OFF
#   L2  Redis link cache ON,  memory cache ON (10,000 links)
# Fixed in every run: C8-C16, C18 fast path, C20 Nginx limit, same data (stage M), same limits (profile P).
# Each run starts from a reset (database from the snapshot, Redis empty, backend restarted = cold cache, counters 0).
# After each run it collects: capacity per step (analyze-steps.mjs), cache hits/misses per layer (backend /metrics),
# link lookups that reached PostgreSQL (pg_stat_statements), backend memory. Everything goes to D:\bench\stage9-<stamp>\.
# Usage (repo root): powershell -ExecutionPolicy Bypass -File bench\run-stage9.ps1 [-Layers L0,L1,L2] [-MinFreeGb 3]
param([string[]]$Layers = @('L0', 'L1', 'L2'), [double]$MinFreeGb = 3.0)
$ErrorActionPreference = 'Continue'
$Layers = @($Layers | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo
$dir = "D:\bench\stage9-$(Get-Date -Format yyyyMMdd-HHmmss)"
New-Item -ItemType Directory -Force $dir | Out-Null
$log = Join-Path $dir 'stage9.log'
function Write-Log($text) { $line = "$(Get-Date -Format s) $text"; try { Add-Content $log $line -ErrorAction Stop } catch { Start-Sleep 1; Add-Content $log $line -ErrorAction SilentlyContinue }; $line }

$fixed = @{ BENCH_REDIRECT_FAST_PATH = 'true'; BENCH_REDIRECT_LIMIT_AT_EDGE = 'true'; BENCH_NGINX_REDIRECT_LIMIT = 'on'; BENCH_ANALYTICS_CACHE_TTL = '30' }
$layerSettings = @{
  L0 = @{ BENCH_REDIRECT_REDIS_CACHE = 'false'; BENCH_REDIRECT_MEMORY_CACHE_MAX = '0' }
  L1 = @{ BENCH_REDIRECT_REDIS_CACHE = 'true';  BENCH_REDIRECT_MEMORY_CACHE_MAX = '0' }
  L2 = @{ BENCH_REDIRECT_REDIS_CACHE = 'true';  BENCH_REDIRECT_MEMORY_CACHE_MAX = '10000' }
}
$files = @('-f', 'compose.bench.yml', '-f', 'compose.bench-obs.yml')

# Cache counters of the backend process (reset with it before every run): pburls_redis_cache_{hits,misses}_total.
function Get-CacheCounters {
  $text = (& curl.exe -s -m 10 http://127.0.0.1:9466/metrics) -join "`n"
  $result = @{}
  foreach ($name in 'url_memory_cache', 'url_cache') {
    foreach ($kind in 'hits', 'misses') {
      $m = [regex]::Matches($text, "pburls_redis_cache_${kind}_total\{[^}]*cache_name=""$name""[^}]*\}\s+([0-9.e+]+)")
      $result["$name.$kind"] = [double](($m | ForEach-Object { [double]$_.Groups[1].Value } | Measure-Object -Sum).Sum)
    }
  }
  $result
}
# Link lookups by short code that reached PostgreSQL (url.repository.js findByShortCode), counted since the reset.
function Get-PgLinkLookups {
  $sql = 'SELECT coalesce(sum(calls),0) FROM pg_stat_statements WHERE query ILIKE ''%SELECT *%FROM "Url"%WHERE short_code = $1%'' AND query NOT ILIKE ''%LIMIT%'' AND query NOT ILIKE ''%user_id%'';'
  [double](($sql | docker exec -i pburls-bench-db-1 psql -U postgres -d pburls_bench -X -q -At -f -) | Select-Object -Last 1)
}

foreach ($layer in $Layers) {
  if (-not $layerSettings.ContainsKey($layer)) { Write-Log "unknown layer $layer"; continue }
  $settings = @{} + $fixed + $layerSettings[$layer]
  foreach ($k in $settings.Keys) { Set-Item "Env:$k" $settings[$k] }
  & docker compose @files --env-file .env.development up -d 2>&1 | Select-Object -Last 1
  & docker compose @files --env-file .env.development up -d --force-recreate backend worker nginx 2>&1 | Select-Object -Last 1
  Start-Sleep 20
  docker restart pburls-bench-alloy-1 | Out-Null
  $envSeen = (docker exec pburls-bench-backend-1 sh -c 'echo REDIS_CACHE=$REDIRECT_REDIS_CACHE MEMORY_MAX=$REDIRECT_MEMORY_CACHE_MAX FAST_PATH=$REDIRECT_FAST_PATH AT_EDGE=$REDIRECT_RATE_LIMIT_AT_EDGE')
  Write-Log "layer ${layer}: backend sees $envSeen"

  # Rule: never measure while Windows is short of memory (a stall invalidated runs before, F25/F27).
  # Give memory WSL no longer uses back to Windows (drop page cache, compact), then wait for Windows to see it.
  wsl -d docker-desktop -u root -e sh -c "sync; echo 3 > /proc/sys/vm/drop_caches; echo 1 > /proc/sys/vm/compact_memory"
  Start-Sleep 20
  $free = [math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB, 1)
  if ($free -lt $MinFreeGb) { Write-Log "STOPPED before ${layer}: only $free GB RAM free (need $MinFreeGb)"; exit 2 }
  $mains = (Get-CimInstance -Namespace root\wmi -ClassName BatteryStatus | Select-Object -First 1).PowerOnline
  $before = Get-Date

  $out = & powershell -ExecutionPolicy Bypass -File bench\run-k6.ps1 -Script t1-redirect -Stage M -Label "s9-$($layer.ToLower())" -Reset -NoCsv 2>&1 | ForEach-Object { "$_" }
  $out | Set-Content (Join-Path $dir "$layer-run-k6.txt")
  $runDir = ($out | Select-String 'output: (.+)$' | Select-Object -Last 1).Matches.Groups[1].Value.Trim()

  # Collected right after the run, before anything restarts the backend.
  $counters = Get-CacheCounters
  $pgLookups = Get-PgLinkLookups
  $mem = docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}' pburls-bench-backend-1 pburls-bench-redis-1 pburls-bench-db-1
  $standby = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-Kernel-Power'; StartTime = $before } -ErrorAction SilentlyContinue | Where-Object { $_.Id -in 506, 507 }).Count
  $steps = if ($runDir) { node bench/analyze-steps.mjs $runDir 2>&1 | ForEach-Object { "$_" } } else { 'no run folder found' }
  $steps | Set-Content (Join-Path $dir "$layer-steps.md")

  $memHits = $counters['url_memory_cache.hits']; $memMiss = $counters['url_memory_cache.misses']
  $redisHits = $counters['url_cache.hits']; $redisMiss = $counters['url_cache.misses']
  $summary = [ordered]@{
    layer = $layer; settings = $settings; runDir = $runDir; ramFreeGb = $free; onMains = $mains; standbyEvents = $standby
    memoryCache = @{ hits = $memHits; misses = $memMiss }; redisCache = @{ hits = $redisHits; misses = $redisMiss }
    pgLinkLookups = $pgLookups; containers = $mem
    safetyStop = (($out | Select-String 'SAFETY STOP' | Select-Object -Last 1) -as [string])
  }
  $summary | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $dir "$layer-summary.json")
  Write-Log ("layer {0} done: run {1} | memory hits {2} / misses {3} | Redis hits {4} / misses {5} | PostgreSQL link lookups {6} | RAM free {7} GB, mains {8}, standby {9}" -f $layer, $runDir, $memHits, $memMiss, $redisHits, $redisMiss, $pgLookups, $free, $mains, $standby)
  ($steps | Select-String 'apacity') | ForEach-Object { Write-Log "  $layer $_" }
}
foreach ($k in (@{} + $fixed + $layerSettings['L0']).Keys) { Remove-Item "Env:$k" -ErrorAction SilentlyContinue }
# Leave the stack in the normal set-up (compose defaults: all layers on).
& docker compose @files --env-file .env.development up -d --force-recreate backend worker nginx 2>&1 | Select-Object -Last 1
Write-Log "done; results in $dir"
