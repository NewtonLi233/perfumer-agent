$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($PSScriptRoot)
$pidFile = Join-Path $root 'runtime\perfumer.json'
if (-not (Test-Path -LiteralPath $pidFile)) { Write-Host 'No owned application PID recorded.'; exit 0 }
$record = Get-Content -LiteralPath $pidFile -Raw | ConvertFrom-Json
$entry = Join-Path $root 'agent\perfumer\src\server.mjs'
$process = Get-CimInstance Win32_Process -Filter "ProcessId = $($record.pid)" -ErrorAction SilentlyContinue
if ($process) {
    if ($record.entry -ne $entry -or -not $process.CommandLine.Contains($entry)) { throw 'PID ownership mismatch; refusing to stop the process.' }
    $live = Get-Process -Id $record.pid
    # PowerShell 7 deserializes ISO dates to DateTime, while Windows PowerShell 5
    # leaves strings. Avoid culture-dependent re-parsing of a UTC DateTime.
    $recordedStart = if ($record.started -is [DateTime]) { $record.started } else { [DateTime]::Parse($record.started, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind) }
    if ([Math]::Abs(($live.StartTime.ToUniversalTime() - $recordedStart.ToUniversalTime()).TotalSeconds) -gt 2) { throw 'PID was reused; refusing to stop the process.' }
    $base = "http://127.0.0.1:$($record.port)"
    $sessions = Invoke-RestMethod -Uri "$base/api/sessions" -TimeoutSec 3
    foreach ($session in $sessions) {
        if ($session.run.status -in @('queued','running','cancelling')) {
            $null = Invoke-RestMethod -Method Post -Uri "$base/api/sessions/$($session.id)/cancel" -ContentType 'application/json' -Body '{}' -TimeoutSec 3
        }
    }
    $running = $true
    for ($i=0; $i -lt 40; $i++) {
        $current = Invoke-RestMethod -Uri "$base/api/sessions" -TimeoutSec 3
        $running = @($current | Where-Object { $_.run.status -in @('queued','running','cancelling') }).Count -gt 0
        if (-not $running) { break }
        Start-Sleep -Milliseconds 500
    }
    if ($running) { throw 'Calculations have not stopped yet. Retry after cancellation completes.' }
    Stop-Process -Id $record.pid
}
Remove-Item -LiteralPath $pidFile
Write-Host 'Perfumer lr1e4 stopped. The shared LLM and old application remain available.'
