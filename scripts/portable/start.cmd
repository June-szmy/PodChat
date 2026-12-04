@echo off
chcp 65001 >nul
cd /d "%~dp0"
"%~dp0node.exe" "%~dp0launcher.mjs"
if errorlevel 1 pause
