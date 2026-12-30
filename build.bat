@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "result=1"
if not defined CARGO_HOME set "CARGO_HOME=C:\rust\CARGO_HOME"
if not defined CARGO_TARGET_DIR set "CARGO_TARGET_DIR=C:\rust\target"
set "TEMP=C:\rust\tmp"
set "TMP=%TEMP%"
if not exist "%TEMP%\" mkdir "%TEMP%"
if not exist "%TEMP%\" goto finish

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\build-portable.ps1" -CompileOnly
set "result=%errorlevel%"

:finish
if not "%result%"=="0" echo [ERROR] NeoBox build failed. Exit code: %result%
if /i not "%~1"=="--no-pause" pause
exit /b %result%
