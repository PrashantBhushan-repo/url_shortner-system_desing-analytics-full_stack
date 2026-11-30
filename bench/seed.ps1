# Seeds the benchmark database (pburls_bench in the pburls-bench stack) for one data stage,
# then exports the short-code list that k6 uses. Output and logs go to D:\bench.
# Usage (repo root):  powershell -ExecutionPolicy Bypass -File bench\seed.ps1 -Stage S
param(
  [ValidateSet('S', 'M', 'L')][string]$Stage = 'S',
  [int]$Days = 90,
  [int]$Seed = 42
)
$ErrorActionPreference = 'Stop'
$sizes = @{ S = @(1000, 100000, 1000000); M = @(10000, 1000000, 10000000); L = @(10000, 1000000, 50000000) }
$users, $links, $clicks = $sizes[$Stage]
# bcrypt (cost 10, same as the app) of the test-only password "BenchLoad#2026" used by every seeded user.
$pwHash = '$2b$10$KEfp9rNl5tCWa73gGfaCjuA6jo8vYoLjraqtxFwCUwd68hwkMkUvu'
$db = 'pburls-bench-db-1'
$repo = Split-Path -Parent $PSScriptRoot
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$log = "D:\bench\logs\seed-$Stage-$stamp.log"

if ((docker inspect -f '{{.State.Health.Status}}' $db 2>$null) -ne 'healthy') { throw "$db is not running and healthy; start the bench stack first." }

"Seeding stage $Stage : $users users, $links links, $clicks clicks over $Days days (seed $Seed)"
# Native tools write notices to stderr; in Windows PowerShell 5 that must not stop the script. psql's exit code decides.
$ErrorActionPreference = 'Continue'
$sw = [Diagnostics.Stopwatch]::StartNew()
Get-Content (Join-Path $PSScriptRoot 'seed.sql') -Raw |
  docker exec -i $db psql -U postgres -d pburls_bench -X -q -v "users=$users" -v "links=$links" -v "clicks=$clicks" -v "days=$Days" -v "seed=$Seed" -v "pw_hash=$pwHash" -f - 2>&1 |
  Tee-Object -FilePath $log
if ($LASTEXITCODE -ne 0) { throw "seed.sql failed (see $log)" }
$sw.Stop()
"Seed finished in {0:N0} s" -f $sw.Elapsed.TotalSeconds | Tee-Object -FilePath $log -Append

# Short codes for k6, most-clicked first, with each link's click count (k6 picks links in the same 80/20 shape).
$codes = "D:\bench\codes\codes-$Stage.csv"
# The query goes in on stdin: Windows PowerShell 5 strips the double quotes Postgres needs around "Url" in arguments.
'COPY (SELECT u.short_code, COALESCE(c.n, 0) AS clicks, u.id AS url_id, u.user_id, us.email FROM "Url" u JOIN "User" us ON us.id = u.user_id LEFT JOIN (SELECT url_id, count(*) AS n FROM "Click" GROUP BY url_id) c ON c.url_id = u.id ORDER BY COALESCE(c.n, 0) DESC, u.id) TO STDOUT WITH CSV HEADER' |
  docker exec -i $db psql -U postgres -d pburls_bench -X -q -f - | Set-Content -Path $codes -Encoding ascii
"Codes exported: $codes ({0:N0} lines)" -f ((Get-Content $codes | Measure-Object -Line).Lines) | Tee-Object -FilePath $log -Append
"Log: $log"
