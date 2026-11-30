# Turns the backend role split (Stage 5, C17) on or off in the benchmark stack.
#   On:  "redirect" serves /r/, "backend" serves the API, dashboards and live updates (Nginx routes by path).
#   Off: one "backend" serves everything (the normal set-up; the redirect container is removed).
# Usage (repo root):
#   powershell -ExecutionPolicy Bypass -File bench\split.ps1 -On -RedirectCpus 0.75 -ApiCpus 0.75
#   powershell -ExecutionPolicy Bypass -File bench\split.ps1 -Off
param([switch]$On, [switch]$Off, [double]$RedirectCpus = 0.75, [double]$ApiCpus = 0.75, [string]$RedirectMem = '512m')
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo
& powershell -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'sync-src.ps1') | Out-Null
$base = @('-f', 'compose.bench.yml', '-f', 'compose.bench-obs.yml')
if ($On) {
  $env:BENCH_REDIRECT_CPUS = "$RedirectCpus"; $env:BENCH_BACKEND_CPUS = "$ApiCpus"; $env:BENCH_REDIRECT_MEM = $RedirectMem
  & docker compose @base -f compose.bench-split.yml --profile split --env-file .env.development up -d --force-recreate backend redirect nginx 2>&1 | Select-Object -Last 2
  Remove-Item Env:BENCH_REDIRECT_CPUS, Env:BENCH_BACKEND_CPUS, Env:BENCH_REDIRECT_MEM
  "Role split ON: redirect $RedirectCpus CPU / $RedirectMem, API backend $ApiCpus CPU"
} elseif ($Off) {
  docker rm -f pburls-bench-redirect-1 2>&1 | Out-Null
  & docker compose @base --env-file .env.development up -d --force-recreate backend nginx 2>&1 | Select-Object -Last 2
  'Role split OFF: one backend serves everything (profile P limits)'
} else { throw 'Use -On or -Off' }
docker restart pburls-bench-alloy-1 | Out-Null   # picks up its scrape targets (the redirect process)
Start-Sleep 15
foreach ($c in 'backend', 'redirect') { $n = "pburls-bench-$c-1"; if (docker ps -q --filter "name=$n") { "{0}: {1} CPU, {2}" -f $c, ((docker inspect $n --format '{{.HostConfig.NanoCpus}}') / 1e9), (docker inspect $n --format '{{.State.Health.Status}}') } }
