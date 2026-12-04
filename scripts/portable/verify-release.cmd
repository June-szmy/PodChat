@echo off
chcp 65001 >nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0verify-release.ps1" %*
set RC=%ERRORLEVEL%
echo.
pause
exit /b %RC%
