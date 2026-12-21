@echo off
chcp 65001 >nul
setlocal
title Remio Agent Studio (http://127.0.0.1:3380)
cd /d "%~dp0"

set "REMIO_PORT=3380"
set "REMIO_URL=http://127.0.0.1:%REMIO_PORT%"

if defined AGENT_AUTOLOOP_HOME goto check_remio
if not exist "%USERPROFILE%\.agent-autoloop\config.json" goto check_remio
echo [Remio] Checking existing agent-autoloop hub...
powershell -NoLogo -NoProfile -Command "try { $r = Invoke-RestMethod 'http://127.0.0.1:3350/healthz' -TimeoutSec 2; if ($r.ok) { exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>&1
if errorlevel 1 (
  echo [Remio] agent-autoloop hub is not responding on 127.0.0.1:3350. Starting it...
  where agent-autoloop >nul 2>&1
  if not errorlevel 1 (
    start "" /B agent-autoloop up >nul 2>&1
    timeout /t 2 /nobreak >nul
  ) else (
    echo [Remio] Warning: agent-autoloop CLI not found in PATH. Continuing anyway.
  )
)

:check_remio
echo [Remio] Checking if Remio is already running on %REMIO_URL%...
powershell -NoLogo -NoProfile -Command "try { $r = Invoke-RestMethod '%REMIO_URL%/api/health' -TimeoutSec 4; if ($r.ok) { exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>&1
if not errorlevel 1 (
  echo [Remio] Already running! Opening %REMIO_URL% in browser...
  start "" "%REMIO_URL%"
  timeout /t 2 /nobreak >nul
  exit /b 0
)

powershell -NoLogo -NoProfile -Command "$c = New-Object System.Net.Sockets.TcpClient; try { if ($c.ConnectAsync('127.0.0.1', %REMIO_PORT%).Wait(500) -and $c.Connected) { exit 0 } else { exit 1 } } catch { exit 1 } finally { $c.Dispose() }" >nul 2>&1
if not errorlevel 1 (
  echo [Remio] Port %REMIO_PORT% is already bound by a running Remio daemon. Opening %REMIO_URL%...
  start "" "%REMIO_URL%"
  timeout /t 2 /nobreak >nul
  exit /b 0
)

if not exist "apps\web\dist\index.html" (
  echo [Remio] Building Web Console for first run...
  call npm run build:web
  if errorlevel 1 (
    echo [Remio] Build failed. Press any key to exit.
    pause >nul
    exit /b 1
  )
)

echo [Remio] Starting Remio Agent Studio at %REMIO_URL% ...
echo [Remio] Close this window or press Ctrl+C to stop the server.
echo.

start "" /B powershell -NoLogo -NoProfile -WindowStyle Hidden -Command "for ($i = 0; $i -lt 30; $i++) { try { $r = Invoke-RestMethod '%REMIO_URL%/api/health' -TimeoutSec 1; if ($r.ok) { Start-Process '%REMIO_URL%'; exit 0 } } catch {}; Start-Sleep -Milliseconds 350 }"

node scripts/start.mjs
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  echo.
  echo [Remio] Server exited with code %EXIT_CODE%. Press any key to close.
  pause >nul
)
exit /b %EXIT_CODE%
