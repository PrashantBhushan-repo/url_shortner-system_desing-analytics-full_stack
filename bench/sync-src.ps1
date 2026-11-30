# Copies backend/ and frontend/ to D:\bench\src so Docker can build the benchmark images.
# Why: the project lives in OneDrive, and Docker's builder refuses files that OneDrive manages
# ("invalid file request ..."). A plain copy on D: has none of that, and keeps build data on D:.
# Run before every benchmark build (the build step in the reset/run scripts calls it).
# Usage (repo root):  powershell -ExecutionPolicy Bypass -File bench\sync-src.ps1
param([string]$Dest = 'D:\bench\src')

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
foreach ($part in 'backend', 'frontend') {
  # /MIR keeps the copy identical (also removes deleted files); excluded folders are not needed in images.
  robocopy (Join-Path $repo $part) (Join-Path $Dest $part) /MIR /NFL /NDL /NJH /NJS /NP /R:1 /W:1 `
    /XD node_modules dist coverage .git .gemini .billing-local data test generated `
    /XF *.log .env .env.* temp-* prisma.config.ts.bak | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy failed for $part (exit $LASTEXITCODE)" }
}
# Grafana/Alloy configuration for compose.bench-obs.yml (mounted from D:, not OneDrive).
$obs = Join-Path (Split-Path -Parent $Dest) 'obs'
$repoObs = Join-Path $repo 'infrastructure\observability'
robocopy (Join-Path $repoObs 'grafana\provisioning') (Join-Path $obs 'grafana\provisioning') /MIR /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed for Grafana provisioning (exit $LASTEXITCODE)" }
robocopy (Join-Path $repoObs 'grafana\dashboards') (Join-Path $obs 'grafana\dashboards') *.json /MIR /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed for Grafana dashboards (exit $LASTEXITCODE)" }
Copy-Item (Join-Path $PSScriptRoot 'obs\dashboards\*.json') (Join-Path $obs 'grafana\dashboards') -Force
Copy-Item (Join-Path $PSScriptRoot 'obs\bench.alloy'), (Join-Path $PSScriptRoot 'obs\prometheus.yml'), (Join-Path $repoObs 'postgres-queries.yaml') $obs -Force
robocopy (Join-Path $PSScriptRoot 'nginx') (Join-Path $obs 'nginx') /MIR /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed for bench nginx overrides (exit $LASTEXITCODE)" }
robocopy (Join-Path $PSScriptRoot 'obs\grafana-bench') (Join-Path $obs 'grafana-bench') /MIR /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed for bench Grafana provisioning (exit $LASTEXITCODE)" }

$commit = (git -C $repo rev-parse --short HEAD) 2>$null
$dirty = if ((git -C $repo status --porcelain) 2>$null) { '+uncommitted' } else { '' }
Set-Content -Path (Join-Path $Dest 'SOURCE.txt') -Value "Copied from $repo at $(Get-Date -Format s), commit $commit$dirty"
"Source copied to $Dest (commit $commit$dirty)"
