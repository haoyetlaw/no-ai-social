@echo off
setlocal
title Human - backup
cd /d "%~dp0"

docker info >nul 2>&1
if errorlevel 1 (
  echo  Docker isn't running. Run start.bat first, then try again.
  pause
  exit /b 1
)

echo  Saving your accounts, posts, messages, photos and videos to the backups folder...
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup.ps1
if errorlevel 1 (
  echo.
  echo  The backup did NOT work. The reason is above.
  pause
  exit /b 1
)
echo.
echo  Saved. To be safe if this computer breaks, copy the backups folder and the file called .env
echo  to a USB stick or another computer. Keep them private: they hold everyone's data.
echo  restore.bat brings a backup back.
echo.
pause
exit /b 0
