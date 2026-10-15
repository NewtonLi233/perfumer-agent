param([switch]$NoBrowser, [switch]$NoLocalLLM)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($PSScriptRoot)
# Optional, ignored machine configuration; defaults use an ordinary local install.
$cfgPath = Join-Path $root 'deployment.local.json'
$cfg = if (Test-Path -LiteralPath $cfgPath) { Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json } else { [pscustomobject]@{} }
$defaults = @{port=8261; node=''; python=(Join-Path $root '.venv\Scripts\python.exe'); shell=''; ollama=''; ollama_host='127.0.0.1:8262'; ollama_models=''}
foreach ($key in $defaults.Keys) { if (-not $cfg.PSObject.Properties[$key]) { $cfg | Add-Member -NotePropertyName $key -NotePropertyValue $defaults[$key] } }
if ($env:PERFUMER_PORT) { $cfg.port = [int]$env:PERFUMER_PORT }
if ($env:PERFUMER_PYTHON) { $cfg.python = $env:PERFUMER_PYTHON }
if ($env:PERFUMER_SHELL) { $cfg.shell = $env:PERFUMER_SHELL }
if (-not $cfg.node) { $cmd = Get-Command node.exe -ErrorAction SilentlyContinue; if ($cmd) { $cfg.node = $cmd.Source } }
if (-not $cfg.shell) {
    $git = Get-Command git.exe -ErrorAction SilentlyContinue
    $candidates = @((Join-Path $env:ProgramFiles 'Git\bin\bash.exe'), (Join-Path $env:LOCALAPPDATA 'Programs\Git\bin\bash.exe'))
    if ($git) { $candidates += Join-Path (Split-Path (Split-Path $git.Source)) 'bin\bash.exe' }
    foreach ($candidate in $candidates) { if (Test-Path -LiteralPath $candidate) { $cfg.shell=$candidate; break } }
}
if (-not $cfg.ollama) { $cmd = Get-Command ollama.exe -ErrorAction SilentlyContinue; if ($cmd) { $cfg.ollama = $cmd.Source } }
$app = Join-Path $root 'agent\perfumer'
$entry = Join-Path $app 'src\server.mjs'
$logs = Join-Path $root 'logs'
$runtime = Join-Path $root 'runtime'
$data = if ($env:PERFUMER_DATA_DIR) { [IO.Path]::GetFullPath($env:PERFUMER_DATA_DIR) } else { Join-Path $root 'data' }
New-Item -ItemType Directory -Path $logs,$runtime,$data -Force | Out-Null
$base = "http://127.0.0.1:$($cfg.port)"
$pidFile = Join-Path $runtime 'perfumer.json'

# Reuse the existing runtime, never copy a Windows venv or language-model blobs.
foreach ($file in @($cfg.node,$cfg.python,$cfg.shell)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing runtime: $file" }
}
$configPath = Join-Path $data 'config.json'
if (-not (Test-Path -LiteralPath $configPath)) { Copy-Item -LiteralPath (Join-Path $app 'config.example.json') -Destination $configPath }
$userConfig = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
# Scientific workers verify required assets when invoked; UI-only use needs none.
$listeners = @(Get-NetTCPConnection -State Listen -LocalPort $cfg.port -ErrorAction SilentlyContinue)
if ($listeners.Count) {
    $meta = Invoke-RestMethod -Uri "$base/api/meta" -TimeoutSec 3
    if ($meta.application -ne 'perfumer-lr1e4' -or [IO.Path]::GetFullPath($meta.app_root) -ne $app) { throw "Port $($cfg.port) is occupied by a different application." }
}

if (-not $NoLocalLLM -and $userConfig.builtin) {
    $llmReady = $false
    try { $null = Invoke-RestMethod -Uri "http://$($cfg.ollama_host)/api/version" -TimeoutSec 2; $llmReady = $true } catch {}
    if (-not $llmReady) {
        $llmPort = [int]($cfg.ollama_host.Split(':')[-1])
        if (Get-NetTCPConnection -State Listen -LocalPort $llmPort -ErrorAction SilentlyContinue) { throw "Existing LLM port $llmPort is occupied but not healthy." }
        if (-not $cfg.ollama -or -not (Test-Path -LiteralPath $cfg.ollama)) { throw 'Install Ollama or set deployment.local.json ollama, or configure an external LLM.' }
        $env:OLLAMA_HOST = $cfg.ollama_host
        if ($cfg.ollama_models) { $env:OLLAMA_MODELS = $cfg.ollama_models }
        $env:OLLAMA_CONTEXT_LENGTH = '16384'
        $env:OLLAMA_NUM_PARALLEL = '1'
        $env:OLLAMA_KEEP_ALIVE = '30m'
        $env:OLLAMA_NO_CLOUD = '1'
        $env:OLLAMA_FLASH_ATTENTION = '1'
        $env:OLLAMA_KV_CACHE_TYPE = 'q8_0'
        $llmLogStamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
        $llmStdout = Join-Path $logs "shared-ollama-$llmLogStamp.stdout.log"
        $llmStderr = Join-Path $logs "shared-ollama-$llmLogStamp.stderr.log"
        $llm = Start-Process -FilePath $cfg.ollama -ArgumentList 'serve' -WorkingDirectory (Split-Path $cfg.ollama) -WindowStyle Hidden -PassThru -RedirectStandardOutput $llmStdout -RedirectStandardError $llmStderr
        @{pid=$llm.Id;stdout=$llmStdout;stderr=$llmStderr;started=$llm.StartTime.ToUniversalTime().ToString('o');note='Shared existing LLM; Stop-Perfumer does not stop it.'} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $runtime 'shared-ollama.started.json')
        for ($i=0; $i -lt 20; $i++) {
            try { $null = Invoke-RestMethod -Uri "http://$($cfg.ollama_host)/api/version" -TimeoutSec 2; $llmReady = $true; break } catch { Start-Sleep -Milliseconds 500 }
        }
        if (-not $llmReady) { throw "Local LLM did not become ready. Read $llmStderr. Use -NoLocalLLM only for an external endpoint." }
    }
}

# The browser may outlive the shared model service. Repair the LLM first even
# when the application itself is already healthy; do not restart active jobs.
if ($listeners.Count) {
    Write-Host "Perfumer lr1e4 is already running; local service check completed: $base"
    if (-not $NoBrowser) { Start-Process $base }
    exit 0
}

$env:PERFUMER_HOST = '127.0.0.1'
$env:PERFUMER_PORT = [string]$cfg.port
$env:PERFUMER_DATA_DIR = $data
$env:PERFUMER_PYTHON = $cfg.python
$env:PERFUMER_SHELL = $cfg.shell
if (-not $env:PERFUMER_MATERIAL_CONFIG -and (Test-Path -LiteralPath (Join-Path $root 'material-assets.json'))) { $env:PERFUMER_MATERIAL_CONFIG = Join-Path $root 'material-assets.json' }
$env:PYTHONUTF8 = '1'
$env:PATH = (Split-Path $cfg.python) + ';' + (Split-Path $cfg.node) + ';' + (Split-Path $cfg.shell) + ';' + $env:PATH
$proc = Start-Process -FilePath $cfg.node -ArgumentList ('"' + $entry + '"') -WorkingDirectory $app -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logs 'perfumer.stdout.log') -RedirectStandardError (Join-Path $logs 'perfumer.stderr.log')
@{pid=$proc.Id;entry=$entry;started=$proc.StartTime.ToUniversalTime().ToString('o');port=$cfg.port;data=$data} | ConvertTo-Json | Set-Content -LiteralPath $pidFile
for ($i=0; $i -lt 30; $i++) {
    try {
        $meta = Invoke-RestMethod -Uri "$base/api/meta" -TimeoutSec 2
        if ($meta.application -eq 'perfumer-lr1e4' -and [IO.Path]::GetFullPath($meta.app_root) -eq $app) {
            Write-Host "Perfumer lr1e4 is running: $base"
            if (-not $NoBrowser) { Start-Process $base }
            exit 0
        }
    } catch {}
    if ($proc.HasExited) { throw "Application exited. Read $logs\perfumer.stderr.log" }
    Start-Sleep -Milliseconds 500
}
throw "Application did not become healthy. Read $logs\perfumer.stderr.log"
