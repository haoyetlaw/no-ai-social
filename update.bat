@echo off
setlocal
rem Windows reads this file while it runs, and the download below may replace it. So a copy does the work.
if /i not "%~1"=="copy" (
  copy /y "%~f0" "%TEMP%\human-update.bat" >nul
  "%TEMP%\human-update.bat" copy "%~dp0."
)
title Human - update
cd /d "%~2"

if not exist ".env" (
  echo  This copy hasn't been set up yet. Run setup.bat instead.
  pause
  exit /b 1
)
where git >nul 2>&1
if errorlevel 1 goto no_git
if not exist ".git" goto no_git

docker info >nul 2>&1
if errorlevel 1 (
  echo  Docker isn't running. Run start.bat first, then try again.
  pause
  exit /b 1
)

echo  1 of 3: Saving a backup first
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup.ps1
if errorlevel 1 (
  echo.
  echo  The backup didn't work, so nothing was updated. The reason is above.
  pause
  exit /b 1
)

echo.
echo  2 of 3: Downloading the newest version
git pull --ff-only
if errorlevel 1 (
  echo.
  echo  The download didn't work, so nothing was updated. The reason is above.
  pause
  exit /b 1
)

echo.
echo  3 of 3: Building and starting it. This takes 5 to 15 minutes.
docker compose up -d --build --wait --wait-timeout 1200
if errorlevel 1 (
  echo.
  echo  The new version didn't start. The last log lines:
  docker compose logs --tail 40
  echo.
  echo  Your data is safe: a backup from just now is in the backups folder.
  pause
  exit /b 1
)
echo.
echo  Updated. Human is running at http://localhost:8080
start "" http://localhost:8080
echo.
pause
exit /b 0

:no_git
echo  This folder can't update itself, because it wasn't downloaded with git.
echo  README.md, "Update to the newest version", says what to do instead.
pause
exit /b 1
