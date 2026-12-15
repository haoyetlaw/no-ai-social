@echo off
setlocal
title Human - stop
cd /d "%~dp0"

docker info >nul 2>&1
if errorlevel 1 (
  echo  Docker isn't running, so Human is already stopped.
  timeout /t 4 >nul
  exit /b 0
)

echo  Stopping Human. Your accounts, posts and uploads are kept.
docker compose stop
echo.
echo  Stopped. Run start.bat to start it again.
timeout /t 4 >nul
exit /b 0
