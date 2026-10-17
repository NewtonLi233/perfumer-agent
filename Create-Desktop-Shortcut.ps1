$ErrorActionPreference = 'Stop'
$desktopPath = [Environment]::GetFolderPath('Desktop')
$shortcutPath = Join-Path $desktopPath 'Perfumer Agent.lnk'
if (Test-Path -LiteralPath $shortcutPath) {
    $shortcutPath = Join-Path $desktopPath 'Perfumer Agent v1.1.0.lnk'
}
if (Test-Path -LiteralPath $shortcutPath) { throw 'A release shortcut already exists. Rename it before creating another.' }
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$shortcut.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + (Join-Path $PSScriptRoot 'Start-Perfumer.ps1') + '"'
$shortcut.WorkingDirectory = $PSScriptRoot
$shortcut.Description = 'Start Perfumer Agent and open the local web interface'
$shortcut.WindowStyle = 7
$shortcut.Save()
Write-Host "Created: $shortcutPath"
