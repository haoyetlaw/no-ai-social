@echo off
setlocal
title Human - restore
cd /d "%~dp0"

docker info >nul 2>&1
if errorlevel 1 (
  echo  Docker isn't running. Run start.bat first, then try again.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File scripts\restore.ps1
echo.
pause
exit /b 0
