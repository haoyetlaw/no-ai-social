@echo off
setlocal
title Human - phone address
cd /d "%~dp0"

echo.
echo  Address to type in the Human app on your Android phone
echo  -----------------------------------------------------
echo  (your phone must be on the same Wi-Fi as this computer)
echo.
for /f "usebackq delims=" %%a in (`powershell -NoProfile -Command "(Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -ne $null -and $_.NetAdapter.Status -eq 'Up' }).IPv4Address.IPAddress"`) do echo      %%a:8080
echo.
echo  If the app says it can't reach Human:
echo   1. Check Human is running (start.bat).
echo   2. Let Windows accept the connection: right-click phone.bat,
echo      choose "Run as administrator", and answer Y below.
echo.

net session >nul 2>&1
if errorlevel 1 goto done
set /p allow= Allow phones on your Wi-Fi to reach Human on port 8080? (Y/N)
if /i not "%allow%"=="Y" goto done
powershell -NoProfile -Command "if (-not (Get-NetFirewallRule -DisplayName 'Human (port 8080)' -ErrorAction SilentlyContinue)) { New-NetFirewallRule -DisplayName 'Human (port 8080)' -Direction Inbound -Protocol TCP -LocalPort 8080 -Profile Private -Action Allow | Out-Null }; 'Done: phones on your private Wi-Fi can now connect.'"

:done
echo.
pause
