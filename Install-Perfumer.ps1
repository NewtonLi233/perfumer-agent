$ErrorActionPreference = 'Stop'
$projectRoot = $PSScriptRoot
$appRoot = Join-Path $projectRoot 'agent\perfumer'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Install Node.js 22.19+ first.' }
if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) { throw 'npm.cmd was not found.' }
if (-not (Get-Command py -ErrorAction SilentlyContinue)) { throw 'Install Python 3.12 with the Windows Python launcher first.' }
Push-Location $projectRoot
try {
    if (-not (Test-Path -LiteralPath '.venv\Scripts\python.exe')) {
        & py -3.12 -m venv .venv
        if ($LASTEXITCODE -ne 0) { throw 'Python environment creation failed.' }
    }
    $pythonExe = Join-Path $projectRoot '.venv\Scripts\python.exe'
    & $pythonExe -m pip install --upgrade pip
    if ($LASTEXITCODE -ne 0) { throw 'pip upgrade failed.' }
    & $pythonExe -m pip install torch==2.5.1 --index-url https://download.pytorch.org/whl/cpu
    if ($LASTEXITCODE -ne 0) { throw 'Torch installation failed.' }
    & $pythonExe -m pip install -r (Join-Path $appRoot 'requirements.txt')
    if ($LASTEXITCODE -ne 0) { throw 'Python dependency installation failed.' }
    Set-Location $appRoot
    & npm.cmd ci
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
    $dataRoot = if ($env:PERFUMER_DATA_DIR) { [IO.Path]::GetFullPath($env:PERFUMER_DATA_DIR) } else { Join-Path $projectRoot 'data' }
    New-Item -ItemType Directory -Force -Path $dataRoot | Out-Null
    $configPath = Join-Path $dataRoot 'config.json'
    if (-not (Test-Path -LiteralPath $configPath)) {
        Copy-Item -LiteralPath (Join-Path $appRoot 'config.example.json') -Destination $configPath
    }
    Write-Host 'Application dependencies installed. Configure your LLM and QE using docs/INSTALL.md.'
} finally { Pop-Location }
