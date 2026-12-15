@echo off
setlocal
title Human - start
cd /d "%~dp0"

if not exist ".env" (
  echo  This copy hasn't been set up yet. Running setup.bat first...
  call "%~dp0setup.bat"
  exit /b %errorlevel%
)

where docker >nul 2>&1
if errorlevel 1 (
  echo  Docker is not installed. Install Docker Desktop, then run setup.bat.
  pause
  exit /b 1
)

docker info >nul 2>&1
if errorlevel 1 (
  echo  Starting Docker Desktop...
  if exist "%ProgramFiles%\Docker\Docker\Docker Desktop.exe" start "" "%ProgramFiles%\Docker\Docker\Docker Desktop.exe"
  set /a tries=0
  goto wait_docker
)
goto up

:wait_docker
timeout /t 3 /nobreak >nul
docker info >nul 2>&1 && goto up
set /a tries+=1
if %tries% lss 60 goto wait_docker
echo  Docker Desktop didn't start within 3 minutes. Open it yourself and try again.
pause
exit /b 1

:up
echo  Starting Human...
docker compose up -d --wait --wait-timeout 600
if errorlevel 1 (
  echo.
  echo  Something didn't start. The last log lines:
  docker compose logs --tail 40
  echo.
  echo  If you changed the code, run setup.bat to rebuild.
  pause
  exit /b 1
)
echo.
echo  Human is running at http://localhost:8080
echo  Using the Android app? Double-click phone.bat for the address to type in it.
start "" http://localhost:8080
timeout /t 4 >nul
exit /b 0
