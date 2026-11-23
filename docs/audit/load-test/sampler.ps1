# Samples CPU seconds and memory of the POS server (by PID) and all postgres
# processes every 2 s until the stop file appears. Output: CSV.
param([int]$ServerPid, [string]$Out, [string]$StopFile)
"t,node_cpu_s,node_mb,pg_cpu_s,pg_mb,pg_procs" | Out-File -Encoding utf8 $Out
while (-not (Test-Path $StopFile)) {
  $n = Get-Process -Id $ServerPid -ErrorAction SilentlyContinue
  $pg = Get-Process -Name postgres -ErrorAction SilentlyContinue
  $line = "{0},{1},{2},{3},{4},{5}" -f (Get-Date -Format o), [math]::Round($n.CPU,2), [math]::Round($n.WorkingSet64/1MB,1), [math]::Round(($pg | Measure-Object CPU -Sum).Sum,2), [math]::Round(($pg | Measure-Object WorkingSet64 -Sum).Sum/1MB,1), $pg.Count
  $line | Out-File -Append -Encoding utf8 $Out
  Start-Sleep -Seconds 2
}
