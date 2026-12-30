@echo off
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0"
if exist "%LOCALAPPDATA%\Python\bin\pythonw.exe" (
    start "" /b "%LOCALAPPDATA%\Python\bin\pythonw.exe" -B "%~dp0build-gui.pyw"
    exit /b
)
where pythonw.exe >nul 2>&1
if not errorlevel 1 (
    start "" /b pythonw.exe -B "%~dp0build-gui.pyw"
    exit /b
)
start "" "%~dp0build-gui.pyw"
