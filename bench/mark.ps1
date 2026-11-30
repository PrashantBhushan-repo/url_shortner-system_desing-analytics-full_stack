# Puts a mark (Grafana annotation) on every graph of the "PBUrls · Bench run" dashboard for one run.
# Used by run-k6.ps1 (run start/end, load steps) and by hand for important points found afterwards,
# e.g. "capacity: 1,200 req/s, p95 98 ms" or "Postgres CPU at 100% of its limit".
# Usage:
#   powershell -ExecutionPolicy Bypass -File bench\mark.ps1 -RunId <id> -Text "capacity reached" [-At "2026-11-27T22:10:30+05:30"] [-Until "..."] [-Kind key]
# -Kind: step (grey, load steps), key (red, important points), run (blue, whole run)
param(
  [Parameter(Mandatory)][string]$RunId,
  [Parameter(Mandatory)][string]$Text,
  [string]$At,
  [string]$Until,
  [ValidateSet('step', 'key', 'run')][string]$Kind = 'key',
  [string]$Grafana = 'http://127.0.0.1:3002'
)
$ErrorActionPreference = 'Stop'
$time = if ($At) { [DateTimeOffset]::Parse($At).ToUnixTimeMilliseconds() } else { [DateTimeOffset]::Now.ToUnixTimeMilliseconds() }
$body = @{ time = $time; tags = @($RunId, "bench-$Kind"); text = $Text }
if ($Until) { $body.timeEnd = [DateTimeOffset]::Parse($Until).ToUnixTimeMilliseconds() }
$json = $body | ConvertTo-Json -Compress
$res = Invoke-RestMethod -Method Post -Uri "$Grafana/api/annotations" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($json))
# Keep a copy with the run's files, so the marks can be re-created if Grafana's data is ever lost.
$dir = Get-ChildItem 'D:\bench\k6-output' -Directory -Filter $RunId -ErrorAction SilentlyContinue | Select-Object -First 1
if ($dir) { Add-Content -Path (Join-Path $dir.FullName 'marks.jsonl') -Value $json -Encoding UTF8 }
"marked ($Kind) on $RunId : $Text  [annotation $($res.id)]"
