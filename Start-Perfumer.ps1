param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$projectRoot = $PSScriptRoot
$appRoot = Join-Path $projectRoot 'agent\perfumer'
$port = if ($env:PERFUMER_PORT) { [int]$env:PERFUMER_PORT } else { 8261 }
$baseUrl = "http://127.0.0.1:$port"
$listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($listener) {
    try { $meta = Invoke-RestMethod "$baseUrl/api/meta" -TimeoutSec 3 } catch { throw "Port $port is occupied by an unrecognized service." }
    if (-not ($meta.tools.name -contains 'relax_structure')) { throw "Port $port is not a Perfumer service." }
    if (-not $NoBrowser) { Start-Process $baseUrl }
    Write-Host "Perfumer is already available at $baseUrl"
    exit 0
}
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) { throw 'Install Node.js 22.19+ and run Install-Perfumer.cmd first.' }
$nodeExe = $nodeCmd.Source
$pythonExe = if ($env:PERFUMER_PYTHON) { $env:PERFUMER_PYTHON } else { Join-Path $projectRoot '.venv\Scripts\python.exe' }
if (-not (Test-Path -LiteralPath $pythonExe)) { throw 'Python environment is missing. Run Install-Perfumer.cmd first.' }
if (-not (Test-Path -LiteralPath (Join-Path $appRoot 'node_modules'))) { throw 'Node dependencies are missing. Run Install-Perfumer.cmd first.' }
if (-not $env:PERFUMER_SHELL) {
    $candidates = @((Join-Path $env:ProgramFiles 'Git\bin\bash.exe'), (Join-Path $env:LOCALAPPDATA 'Programs\Git\bin\bash.exe'))
    $gitCmd = Get-Command git.exe -ErrorAction SilentlyContinue
    if ($gitCmd) { $candidates += Join-Path (Split-Path (Split-Path $gitCmd.Source)) 'bin\bash.exe' }
    foreach ($candidate in $candidates) { if (Test-Path -LiteralPath $candidate) { $env:PERFUMER_SHELL = $candidate; break } }
    if (-not $env:PERFUMER_SHELL) { throw 'Install Git for Windows or set PERFUMER_SHELL to its bash.exe.' }
}
$dataRoot = if ($env:PERFUMER_DATA_DIR) { [IO.Path]::GetFullPath($env:PERFUMER_DATA_DIR) } else { $appRoot }
New-Item -ItemType Directory -Force -Path $dataRoot | Out-Null
if (-not (Test-Path -LiteralPath (Join-Path $dataRoot 'config.json'))) {
    Copy-Item -LiteralPath (Join-Path $appRoot 'config.example.json') -Destination (Join-Path $dataRoot 'config.json')
}
$logsRoot = Join-Path $projectRoot 'logs'
New-Item -ItemType Directory -Force -Path $logsRoot | Out-Null
$env:PERFUMER_HOST = '127.0.0.1'
$env:PERFUMER_PORT = "$port"
$env:PERFUMER_PYTHON = $pythonExe
$process = Start-Process -FilePath $nodeExe -ArgumentList 'src/server.mjs' -WorkingDirectory $appRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logsRoot 'server.log') -RedirectStandardError (Join-Path $logsRoot 'server-error.log')
@{pid=$process.Id; executable=$nodeExe; port=$port; data_root=$dataRoot} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $logsRoot 'service.json') -Encoding UTF8
for ($attempt = 0; $attempt -lt 30; $attempt++) {
    if ($process.HasExited) { throw 'Perfumer exited during startup. See logs/server-error.log.' }
    try {
        $meta = Invoke-RestMethod "$baseUrl/api/meta" -TimeoutSec 2
        if ($meta.tools.name -contains 'relax_structure') {
            if (-not $NoBrowser) { Start-Process $baseUrl }
            Write-Host "Perfumer started at $baseUrl"
            exit 0
        }
    } catch {}
    Start-Sleep -Seconds 1
}
throw 'Startup timed out. See logs/server-error.log.'
