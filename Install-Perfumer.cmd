@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-Perfumer.ps1"
if errorlevel 1 pause
