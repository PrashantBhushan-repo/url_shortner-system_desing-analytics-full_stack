# Prints a Markdown snapshot of the machine and Docker environment for the performance report.
# Usage (from the repo root):  powershell -ExecutionPolicy Bypass -File docs\benchmarks\env-snapshot.ps1 -Label "Stage 1 baseline"
# Paste the output into the stage's "Environment at start" block in PERFORMANCE_REPORT.md.
param([string]$Label = "snapshot")

$ErrorActionPreference = 'SilentlyContinue'
$os   = Get-CimInstance Win32_OperatingSystem
$cpu  = Get-CimInstance Win32_Processor
$busy = (Get-Counter '\Processor(_Total)\% Processor Time' -SampleInterval 1 -MaxSamples 2).CounterSamples[-1].CookedValue
$ramT = $os.TotalVisibleMemorySize / 1MB
$ramF = $os.FreePhysicalMemory / 1MB
$c = Get-PSDrive C; $d = Get-PSDrive D
$vhdx = Get-Item D:\DockerDesktop\wsl\disk\docker_data.vhdx
$vm = Get-Process vmmemWSL
$commit = (git rev-parse --short HEAD) 2>$null
$dirty = if ((git status --porcelain) 2>$null) { ' (uncommitted changes)' } else { '' }

"#### Environment: $Label ($(Get-Date -Format 'yyyy-MM-dd HH:mm'))"
""
"| Item | Value |"
"|---|---|"
"| Commit | ``$commit``$dirty |"
"| CPU | $($cpu.Name.Trim()): $($cpu.NumberOfCores) cores / $($cpu.NumberOfLogicalProcessors) threads, $([math]::Round($busy))% busy |"
"| RAM | {0:N1} GB total, {1:N1} GB used, **{2:N1} GB free** |" -f $ramT, ($ramT - $ramF), $ramF
"| Disk C: | {0:N1} GB free of {1:N1} GB |" -f ($c.Free/1GB), (($c.Used+$c.Free)/1GB)
"| Disk D: | {0:N1} GB free of {1:N1} GB |" -f ($d.Free/1GB), (($d.Used+$d.Free)/1GB)
"| Docker data disk (D:) | {0:N1} GB |" -f ($vhdx.Length/1GB)
"| Docker VM RAM in use (vmmemWSL) | {0:N1} GB |" -f ($vm.WorkingSet64/1GB)
$dcpu = docker info --format '{{.NCPU}}'; $dmem = [double](docker info --format '{{.MemTotal}}')
"| Docker limits | {0} CPUs, {1:N1} GB RAM |" -f $dcpu, ($dmem/1GB)
"| Docker / Node / npm | $(docker version --format '{{.Server.Version}}') / $(node -v) / $(npm -v) |"
""
"Containers running (inside Docker):"
""
"| Container | Image | CPU % | Memory used / limit | Net I/O | Block I/O |"
"|---|---|---|---|---|---|"
docker stats --no-stream --format "| {{.Name}} | | {{.CPUPerc}} | {{.MemUsage}} | {{.NetIO}} | {{.BlockIO}} |" | ForEach-Object {
  $name = ($_ -split '\|')[1].Trim()
  $img = (docker inspect $name --format '{{.Config.Image}}') -replace '@sha256:.*$', ''
  $_ -replace '^\| ([^|]+) \| \|', "| `$1 | $img |"
}
""
"Processes outside Docker (Windows):"
""
"| Process | Count | RAM |"
"|---|---|---|"
Get-Process node, k6, Code, chrome, msedge -ErrorAction SilentlyContinue | Group-Object Name | ForEach-Object {
  "| {0} | {1} | {2:N0} MB |" -f $_.Name, $_.Count, (($_.Group | Measure-Object WorkingSet64 -Sum).Sum/1MB)
}
