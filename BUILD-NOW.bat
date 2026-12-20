@echo off
setlocal EnableExtensions
title BBK Gym System - Build single EXE
color 0B
cd /d "%~dp0"

echo.
echo ============================================
echo   BBK Gym System - Build single EXE
echo ============================================
echo.

where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js not found. Install it from https://nodejs.org/
    pause
    exit /b 1
)

if not exist "python-bridge\BBK-Bridge.exe" (
    echo [ERROR] python-bridge\BBK-Bridge.exe is missing.
    echo Build it first: cd python-bridge ^&^& pyinstaller BBK-Bridge.spec
    pause
    exit /b 1
)

if not exist "node_modules\electron-builder" (
    echo [1/4] Installing build dependencies...
    call npm install --no-fund --no-audit
    if errorlevel 1 (
        echo [ERROR] npm install failed.
        pause
        exit /b 1
    )
) else (
    echo [1/4] Build dependencies: OK
)

REM Keep builder cache and temp files on this drive so a full C: drive cannot break the build
set "ELECTRON_BUILDER_CACHE=%~dp0build-cache"
set "TEMP=%~dp0build-cache\tmp"
set "TMP=%TEMP%"
set "CSC_IDENTITY_AUTO_DISCOVERY=false"
if not exist "%TEMP%" mkdir "%TEMP%"

REM winCodeSign (used to put the icon into the EXE) contains macOS symlinks that Windows
REM refuses to create without admin / Developer Mode, so extract it without the darwin folder.
set "WCS_DIR=%ELECTRON_BUILDER_CACHE%\winCodeSign"
set "WCS=%WCS_DIR%\winCodeSign-2.6.0"
set "WCS_7Z=%WCS_DIR%\winCodeSign-2.6.0.7z"
if exist "%WCS%\rcedit-x64.exe" (
    echo [2/4] Icon tool: OK
) else (
    echo [2/4] Preparing icon tool...
    if not exist "%WCS_DIR%" mkdir "%WCS_DIR%"
    if not exist "%WCS_7Z%" (
        powershell -NoProfile -Command "Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/electron-userland/electron-builder-binaries/releases/download/winCodeSign-2.6.0/winCodeSign-2.6.0.7z' -OutFile '%WCS_7Z%'"
    )
    "node_modules\7zip-bin\win\x64\7za.exe" x -y -bd -bso0 "-xr!darwin" "%WCS_7Z%" "-o%WCS%"
    if not exist "%WCS%\rcedit-x64.exe" (
        echo [ERROR] Could not prepare winCodeSign. Check internet connection and retry.
        pause
        exit /b 1
    )
)

echo [3/4] Building EXE (takes a few minutes)...
if exist "dist\win-unpacked" rmdir /s /q "dist\win-unpacked"
call npm run build:portable
if errorlevel 1 (
    color 0C
    echo.
    echo [ERROR] Build failed. See messages above.
    pause
    exit /b 1
)

set "OUT_EXE="
for %%F in ("dist\BBK-Gym-System-*.exe") do set "OUT_EXE=%%~fF"
if not defined OUT_EXE (
    echo [ERROR] Build finished but no EXE was found in dist\
    pause
    exit /b 1
)

echo [4/4] Done.
echo.
echo ============================================
echo   EXE ready:
echo   %OUT_EXE%
echo ============================================
echo.
echo Deliver this single file to the gym PC. On first run it creates
echo config.json and logs\ next to itself - edit config.json there to
echo set the fingerprint device IP and door lock COM port.
echo.
explorer /select,"%OUT_EXE%"
pause
endlocal
