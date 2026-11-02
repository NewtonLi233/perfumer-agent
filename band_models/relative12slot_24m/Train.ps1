param(
    [string]$Python = 'D:\Zhiwei\perfumer2\.venv\Scripts\python.exe',
    [switch]$Resume,
    [string]$RunDir = '',
    [int]$MaxUpdates = 0
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Python -PathType Leaf)) {
    throw "Python environment not found: $Python. Supply -Python with your environment path."
}
$trainArguments = @('-u', (Join-Path $PSScriptRoot 'train.py'), '--config', (Join-Path $PSScriptRoot 'configs\train_24m.json'))
if ($Resume) { $trainArguments += '--resume' }
if ($RunDir) { $trainArguments += @('--run-dir', $RunDir) }
if ($MaxUpdates -gt 0) { $trainArguments += @('--max-updates', [string]$MaxUpdates) }
& $Python @trainArguments
exit $LASTEXITCODE
