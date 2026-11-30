# Saves the seeded benchmark database so every test can start from identical data.
#  1. A template database pburls_seed_<stage> inside the bench Postgres (fast resets: seconds).
#  2. A pg_dump file /bench/dumps/seed-<stage>.dump in the bench_dumps volume (inside Docker's disk on D:);
#     a backup that survives losing the database volume. Restore with pg_restore.
# Usage (repo root):  powershell -ExecutionPolicy Bypass -File bench\snapshot.ps1 -Stage S
param([ValidateSet('S', 'M', 'L')][string]$Stage = 'S')
$ErrorActionPreference = 'Continue'   # native tools write progress to stderr; exit codes are checked instead
$repo = Split-Path -Parent $PSScriptRoot
$compose = @('compose', '-f', (Join-Path $repo 'compose.bench.yml'), '--env-file', (Join-Path $repo '.env.development'))
$db = 'pburls-bench-db-1'
$template = "pburls_seed_$($Stage.ToLower())"

function Invoke-Sql([string]$sql, [string]$database = 'postgres') {
  $sql | docker exec -i $db psql -U postgres -d $database -X -q -v ON_ERROR_STOP=1 -f -
  if ($LASTEXITCODE -ne 0) { throw "SQL failed: $sql" }
}

$sw = [Diagnostics.Stopwatch]::StartNew()
# A database can only be copied while nothing is connected to it.
& docker @compose stop backend worker | Out-Null
Invoke-Sql "DROP DATABASE IF EXISTS $template;"
Invoke-Sql "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'pburls_bench' AND pid <> pg_backend_pid();" | Out-Null
Invoke-Sql "CREATE DATABASE $template TEMPLATE pburls_bench;"
"Template database $template created"

docker exec $db pg_dump -U postgres -d pburls_bench -Fc -Z 6 -f "/bench/dumps/seed-$Stage.dump"
if ($LASTEXITCODE -ne 0) { throw 'pg_dump failed' }
$size = docker exec $db stat -c %s "/bench/dumps/seed-$Stage.dump"
"Dump written: bench_dumps volume /bench/dumps/seed-$Stage.dump ({0:N0} MB)" -f ([double]$size / 1MB)

& docker @compose start backend worker | Out-Null
$sw.Stop()
"Snapshot done in {0:N0} s" -f $sw.Elapsed.TotalSeconds
