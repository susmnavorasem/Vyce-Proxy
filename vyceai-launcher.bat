@echo off
REM VyceAI desktop launcher -- double-click to start the app.
REM Runs `npm run electron:dev` (builds the bundle then launches Electron).
REM Pass --hidden only from vyceai-launcher.vbs. Direct runs stay diagnostic.

setlocal
set "LAUNCH_MODE=visible"
if /i "%~1"=="--hidden" set "LAUNCH_MODE=hidden"

set "PROJECT_DIR=%~dp0"
cd /d "%PROJECT_DIR%"
if errorlevel 1 (
  echo [vyce-launcher] could not change to project directory: %PROJECT_DIR%
  set "EXIT_CODE=1"
  goto :failed
)

if not exist package.json (
  echo [vyce-launcher] package.json not found in %PROJECT_DIR%
  set "EXIT_CODE=1"
  goto :failed
)

if not exist node_modules (
  echo [vyce-launcher] node_modules missing, running npm install...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo [vyce-launcher] npm install failed
    set "EXIT_CODE=1"
    goto :failed
  )
)

echo [vyce-launcher] starting VyceAI...
call npm run electron:dev
set "EXIT_CODE=%errorlevel%"
if not "%EXIT_CODE%"=="0" (
  echo.
  echo [vyce-launcher] electron:dev exited with code %EXIT_CODE%
  goto :failed
)

endlocal & exit /b 0

:failed
if /i "%LAUNCH_MODE%"=="hidden" goto :exit
echo.
echo [vyce-launcher] Press any key to close this diagnostic window.
pause >nul

:exit
endlocal & exit /b %EXIT_CODE%
