@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title BBK Hardware Bridge
color 0A

echo.
echo ============================================
echo   BBK Desktop App - Starting
echo ============================================
echo   Working directory: %CD%
echo.

if not exist "logs" mkdir "logs"
if not exist "python-bridge\logs" mkdir "python-bridge\logs"

REM ---- [1] Node.js ----
where node >nul 2>&1
if errorlevel 1 (
    color 0C
    echo [ERROR] Node.js is not installed.
    echo Download LTS from: https://nodejs.org/
    echo Then restart PC and run START.bat again.
    echo.
    pause
    exit /b 1
)
for /f "tokens=*" %%v in ('node -v') do echo [1/4] Node.js: %%v

REM ---- [2] Bridge EXE required ----
if not exist "python-bridge\BBK-Bridge.exe" (
    color 0C
    echo [ERROR] python-bridge\BBK-Bridge.exe is missing!
    echo This package requires the bridge EXE.
    echo.
    pause
    exit /b 1
)
echo [2/4] BBK-Bridge.exe: OK

REM ---- [3] npm dependencies ----
if not exist "node_modules\electron\cli.js" (
    echo [3/4] Installing dependencies first run...
    echo       This can take 2-5 minutes. Please wait.
    echo.
    call npm install --no-fund --no-audit
    if errorlevel 1 (
        color 0C
        echo.
        echo [ERROR] npm install failed.
        echo Check internet connection, then retry.
        echo.
        pause
        exit /b 1
    )
) else (
    echo [3/4] Dependencies: OK
)

if not exist "node_modules\electron\cli.js" (
    color 0C
    echo [ERROR] Electron failed to install.
    echo Run: npm install
    echo.
    pause
    exit /b 1
)

REM Ensure cloudflared is present when configured (non-fatal if install fails)
if not exist "node_modules\cloudflared" (
    echo       Installing cloudflared optional tunnel...
    call npm install cloudflared --no-fund --no-audit >nul 2>&1
)

REM ---- [4] Start bridge EXE, wait until healthy ----
echo [4/4] Starting hardware bridge EXE...
taskkill /F /IM BBK-Bridge.exe >nul 2>&1
timeout /t 1 /nobreak >nul

start "BBK-Bridge" /min "python-bridge\BBK-Bridge.exe"
if errorlevel 1 (
    color 0C
    echo [ERROR] Failed to launch BBK-Bridge.exe
    echo If Windows Defender blocked it, allow the file and retry.
    pause
    exit /b 1
)

echo       Waiting for bridge on port 8000...
set /a _tries=0
:wait_health
set /a _tries+=1
powershell -NoProfile -Command "try { $r=Invoke-WebRequest -Uri http://127.0.0.1:8000/health -UseBasicParsing -TimeoutSec 2; if($r.StatusCode -eq 200){exit 0}else{exit 1} } catch { exit 1 }" >nul 2>&1
if not errorlevel 1 goto health_ok
if %_tries% GEQ 30 (
    color 0E
    echo [WARN] Bridge health check timed out after ~30s.
    echo       Continuing to start Electron anyway...
    echo       Check python-bridge\logs\python-bridge.log
    goto start_electron
)
timeout /t 1 /nobreak >nul
goto wait_health

:health_ok
echo       Bridge is healthy.

:start_electron
echo.
echo ============================================
echo   Starting Electron Desktop App
echo ============================================
echo   Keep this window open while the app runs.
echo   Close this window or press Ctrl+C to stop.
echo.

REM Launch Electron via node (most reliable on Windows)
node "node_modules\electron\cli.js" .
set _exit=%errorlevel%

echo.
echo Stopping hardware bridge...
taskkill /F /IM BBK-Bridge.exe >nul 2>&1

echo.
if %_exit% neq 0 (
    color 0C
    echo [ERROR] App exited with code %_exit%
    echo Check logs\electron.log for details.
) else (
    echo App stopped.
)
echo.
pause
endlocal
exit /b %_exit%
