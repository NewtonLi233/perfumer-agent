$ErrorActionPreference = 'Stop'
$statePath = Join-Path $PSScriptRoot 'logs\service.json'
if (-not (Test-Path -LiteralPath $statePath)) { Write-Host 'No service started by this launcher was found.'; exit 0 }
$state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
$proc = Get-CimInstance Win32_Process -Filter "ProcessId = $($state.pid)" -ErrorAction SilentlyContinue
if ($proc) {
    if ($proc.ExecutablePath -ne $state.executable -or $proc.CommandLine -notmatch 'src[/\\]server\.mjs') {
        throw 'Saved PID no longer belongs to the Perfumer launcher. Nothing was stopped.'
    }
    # A child may own a Python or WSL calculation; never stop that job abruptly.
    $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($state.pid)" -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'conhost.exe' })
    if ($children.Count -gt 0) { throw 'A worker is still running. Cancel the calculation in the web UI and wait for it to finish.' }
    $sessionsRoot = Join-Path $state.data_root 'sessions'
    if (Test-Path -LiteralPath $sessionsRoot) {
        foreach ($file in Get-ChildItem -LiteralPath $sessionsRoot -Filter '*.json' -File) {
            $session = Get-Content -LiteralPath $file.FullName -Raw | ConvertFrom-Json
            if ($session.run.status -in @('queued','running','cancelling')) {
                throw 'A conversation is active. Finish or cancel it in the web UI before stopping.'
            }
        }
    }
    Stop-Process -Id $state.pid -ErrorAction Stop
}
Remove-Item -LiteralPath $statePath
Write-Host 'Perfumer stopped. Your separately managed LLM service was not changed.'
