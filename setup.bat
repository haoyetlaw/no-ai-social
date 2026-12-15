@echo off
setlocal
title Human - setup
cd /d "%~dp0"

echo.
echo  Human: first-time setup
echo  =======================
echo.

where docker >nul 2>&1
if errorlevel 1 (
  echo  Docker is not installed.
  echo  Install Docker Desktop from https://www.docker.com/products/docker-desktop/
  echo  then run setup.bat again.
  echo.
  pause
  exit /b 1
)

call :ensure_docker || exit /b 1

if not exist ".env" (
  copy /y ".env.example" ".env" >nul
  echo  Created .env from .env.example. Edit it later to change settings,
  echo  for example ADMIN_EMAILS=you@example.com to make yourself an admin.
) else (
  echo  Keeping your existing .env file.
)
echo.

echo  Building and starting everything. The first build takes 5 to 15 minutes,
echo  mostly compiling the API. Later starts take seconds.
echo.
docker compose up -d --build --wait --wait-timeout 1200
if errorlevel 1 (
  echo.
  echo  Something didn't start. The last log lines:
  docker compose logs --tail 40
  echo.
  pause
  exit /b 1
)

echo.
echo  Done. Human is running at http://localhost:8080
echo  From now on, use start.bat to start it and stop.bat to stop it.
start "" http://localhost:8080
echo.
pause
exit /b 0

:ensure_docker
docker info >nul 2>&1 && exit /b 0
echo  Starting Docker Desktop...
if exist "%ProgramFiles%\Docker\Docker\Docker Desktop.exe" start "" "%ProgramFiles%\Docker\Docker\Docker Desktop.exe"
set /a tries=0
:wait_docker
timeout /t 3 /nobreak >nul
docker info >nul 2>&1 && (echo  Docker is ready. & echo. & exit /b 0)
set /a tries+=1
if %tries% lss 60 goto wait_docker
echo  Docker Desktop didn't start within 3 minutes. Open it yourself, wait until
echo  it says it is running, then try again.
pause
exit /b 1
