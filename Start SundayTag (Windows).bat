@echo off
title SundayTag
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 goto nonode
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)"
if errorlevel 1 goto oldnode

rem Open the browser a moment after the server starts.
start "" /b cmd /c "timeout /t 3 /nobreak >nul & start http://localhost:3000"
node --disable-warning=ExperimentalWarning server\index.js
echo.
echo SundayTag stopped. Press any key to close this window.
pause >nul
exit /b

:nonode
echo.
echo  SundayTag needs Node.js, which isn't installed on this computer yet.
echo  Your browser will open the download page: choose the "LTS" version,
echo  run the installer with the default options, then double-click this file again.
echo.
start https://nodejs.org/en/download
pause
exit /b

:oldnode
echo.
echo  This computer's Node.js is too old for SundayTag (version 22.13 or newer is needed).
echo  Install the current "LTS" version from the page that opens, then double-click this file again.
echo.
start https://nodejs.org/en/download
pause
exit /b
