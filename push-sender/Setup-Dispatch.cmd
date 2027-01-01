@echo off
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0deploy-edge.ps1"
pause
