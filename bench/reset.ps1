# Puts the benchmark stack back to the exact seeded state before a test run:
#  stop backend + worker -> recreate pburls_bench from the template -> empty Redis
#  -> reset query statistics -> start backend + worker -> wait until healthy -> clear the Docker VM file cache.
# Usage (repo root):  powershell -ExecutionPolicy Bypass -File bench\reset.ps1 -Stage S
param([ValidateSet('S', 'M', 'L')][string]$Stage = 'S')
$ErrorActionPreference = 'Continue'   # native tools write progress to stderr; exit codes are checked instead
$repo = Split-Path -Parent $PSScriptRoot
$compose = @('compose', '-f', (Join-Path $repo 'compose.bench.yml'), '--env-file', (Join-Path $repo '.env.development'))
$db = 'pburls-bench-db-1'
$template = "pburls_seed_$($Stage.ToLower())"

function Invoke-Sql([string]$sql, [string]$database = 'postgres') {
  $out = $sql | docker exec -i $db psql -U postgres -d $database -X -q -At -v ON_ERROR_STOP=1 -f -
  if ($LASTEXITCODE -ne 0) { throw "SQL failed: $sql" }
  $out
}

$sw = [Diagnostics.Stopwatch]::StartNew()
if (-not (Invoke-Sql "SELECT 1 FROM pg_database WHERE datname = '$template';")) {
  throw "Template $template not found. Seed stage $Stage and run bench\snapshot.ps1 -Stage $Stage first."
}

& docker @compose stop backend worker | Out-Null
# Role split (C17): the redirect process, if it exists, is stopped and started with the backend.
$hasRedirect = [bool](docker ps -a --filter 'name=pburls-bench-redirect-1' --format '{{.Names}}')
if ($hasRedirect) { docker stop pburls-bench-redirect-1 | Out-Null }
Invoke-Sql "DROP DATABASE IF EXISTS pburls_bench WITH (FORCE);" | Out-Null
Invoke-Sql "CREATE DATABASE pburls_bench TEMPLATE $template;" | Out-Null
Invoke-Sql "CREATE EXTENSION IF NOT EXISTS pg_stat_statements; SELECT pg_stat_statements_reset();" 'pburls_bench' | Out-Null
docker exec pburls-bench-redis-1 redis-cli FLUSHALL | Out-Null
docker exec pburls-bench-redis-1 redis-cli CONFIG RESETSTAT | Out-Null

& docker @compose start backend worker | Out-Null
if ($hasRedirect) { docker start pburls-bench-redirect-1 | Out-Null }
$deadline = (Get-Date).AddSeconds(120)
do {
  Start-Sleep -Seconds 2
  $health = docker inspect -f '{{.State.Health.Status}}' pburls-bench-backend-1
  $workerUp = (docker compose -f (Join-Path $repo 'compose.bench.yml') --env-file (Join-Path $repo '.env.development') logs --since 2m worker 2>&1 | Select-String 'listening for events')
} until (($health -eq 'healthy' -and $workerUp) -or (Get-Date) -gt $deadline)
if ($health -ne 'healthy' -or -not $workerUp) { throw "Stack not healthy after reset (backend: $health)" }

# The Docker VM keeps file cache from the copy; give that RAM back to Windows before measuring.
wsl -d docker-desktop -u root -e sh -c "sync; echo 3 > /proc/sys/vm/drop_caches"
$sw.Stop()

$counts = Invoke-Sql 'SELECT (SELECT count(*) FROM "Url") || '' links, '' || (SELECT count(*) FROM "Click") || '' clicks'';' 'pburls_bench'
"Reset to seed stage $Stage in {0:N0} s: $counts; Redis empty; query stats cleared; backend healthy, worker listening" -f $sw.Elapsed.TotalSeconds
