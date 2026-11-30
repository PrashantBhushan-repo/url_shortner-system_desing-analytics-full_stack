# Saves one run's Grafana results: a PNG of every panel of "PBUrls · Bench run" (with the run's marks drawn on them),
# one full-dashboard PNG, and the raw numbers behind every graph (JSON), into the run's folder on D:.
# -Publish also copies the PNGs into the repo (docs/benchmarks/screenshots/<stage>/<run id>/) for the report:
# used for the median run of each test.
# Usage: powershell -ExecutionPolicy Bypass -File bench\capture-run.ps1 -RunId <id> [-Stage stage-1] [-Publish] [-From <time> -To <time>]
param(
  [Parameter(Mandatory)][string]$RunId,
  [string]$Stage = 'stage-1',
  [switch]$Publish,
  [string]$From,
  [string]$To,
  [string]$Grafana = 'http://127.0.0.1:3002'
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$runDir = Join-Path 'D:\bench\k6-output' $RunId
if (-not (Test-Path $runDir)) { throw "No run folder $runDir" }

# Time window: the run plus 1 minute either side (taken from run-window.json written by run-k6.ps1).
if (-not $From) {
  $w = Get-Content (Join-Path $runDir 'run-window.json') -Raw | ConvertFrom-Json
  $From = $w.start; $To = $w.end
}
$fromMs = [DateTimeOffset]::Parse($From).AddMinutes(-1).ToUnixTimeMilliseconds()
$toMs = [DateTimeOffset]::Parse($To).AddMinutes(1).ToUnixTimeMilliseconds()

# Marks: if Grafana has none for this run (e.g. its data was reset), put them back from the run's marks.jsonl copy.
$marksFile = Join-Path $runDir 'marks.jsonl'
# (PowerShell 5 turns an empty JSON list into one empty object, so count entries that have an id.)
$have = @((Invoke-RestMethod "$Grafana/api/annotations?tags=$([uri]::EscapeDataString($RunId))&limit=500") | ForEach-Object { $_ } | Where-Object { $_.id })
if ($have.Count -eq 0 -and (Test-Path $marksFile)) {
  foreach ($line in Get-Content $marksFile -Encoding UTF8) {
    if ($line.Trim()) { Invoke-RestMethod -Method Post -Uri "$Grafana/api/annotations" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($line)) | Out-Null }
  }
  "Restored $((Get-Content $marksFile).Count) marks from $marksFile"
}

$out = Join-Path $runDir 'grafana'
New-Item -ItemType Directory -Force $out, (Join-Path $out 'data') | Out-Null
$dash = (Invoke-RestMethod "$Grafana/api/dashboards/uid/pburls-bench").dashboard
$q = "orgId=1&from=$fromMs&to=$toMs&var-testid=$([uri]::EscapeDataString($RunId))&theme=light"

function Save-Shot($url, $file, $size) {
  # Headless Chrome, at most 45 s per picture (it can hang on a page that never goes idle), one retry.
  foreach ($try in 1, 2) {
    $chromeArgs = @('--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--disable-extensions',
      '--user-data-dir=D:\bench\chrome-profile', "--window-size=$size", '--virtual-time-budget=15000', "--screenshot=`"$file`"", "`"$url`"")
    $proc = Start-Process -FilePath $chrome -ArgumentList $chromeArgs -PassThru -WindowStyle Hidden
    if (-not $proc.WaitForExit(45000)) {
      Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*bench\chrome-profile*' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    }
    if (Test-Path $file) { return }
  }
  Write-Warning "screenshot failed after 2 tries: $file"
}
function Get-Slug($s) { (($s -replace '[^A-Za-z0-9]+', '-').Trim('-')).ToLower() }

# Prometheus range queries need the dashboard variables filled in: $__rate_interval = 4 x the 5 s collection interval.
$stepS = [Math]::Max(5, [int](($toMs - $fromMs) / 1000 / 600))
$n = 0
foreach ($p in $dash.panels) {
  if ($p.type -eq 'row') { continue }
  $n++
  $name = '{0:D2}-{1}' -f $n, (Get-Slug $p.title)
  Save-Shot "$Grafana/d-solo/pburls-bench/x?$q&panelId=$($p.id)" (Join-Path $out "$name.png") '1400,750'
  $series = foreach ($t in $p.targets) {
    $expr = $t.expr.Replace('$testid', $RunId).Replace('$__rate_interval', '20s')
    $r = Invoke-RestMethod "$Grafana/api/datasources/proxy/uid/prometheus/api/v1/query_range?query=$([uri]::EscapeDataString($expr))&start=$($fromMs/1000)&end=$($toMs/1000)&step=$stepS"
    [pscustomobject]@{ legend = $t.legendFormat; expr = $expr; result = $r.data.result }
  }
  [pscustomobject]@{ panel = $p.title; unit = $p.fieldConfig.defaults.unit; series = $series } |
    ConvertTo-Json -Depth 12 -Compress | Set-Content -Encoding UTF8 (Join-Path $out "data\$name.json")
}
# Whole dashboard on one image (kiosk mode hides Grafana's menus).
Save-Shot "$Grafana/d/pburls-bench/x?$q&kiosk" (Join-Path $out '00-full-dashboard.png') '1800,5200'

# The marks on this run, for the record.
Invoke-RestMethod "$Grafana/api/annotations?tags=$([uri]::EscapeDataString($RunId))&limit=500" |
  ConvertTo-Json -Depth 5 | Set-Content -Encoding UTF8 (Join-Path $out 'marks.json')

"Saved $n panels + full dashboard + data to $out"
if ($Publish) {
  $dest = Join-Path $repo "docs\benchmarks\screenshots\$Stage\$RunId"
  New-Item -ItemType Directory -Force $dest | Out-Null
  Copy-Item (Join-Path $out '*.png') $dest -Force
  "Copied PNGs to $dest"
}
