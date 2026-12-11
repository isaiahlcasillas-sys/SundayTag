@echo off
title SundayTag Print Station
rem Opens the SundayTag print station in its own Chrome (or Edge) window that prints name tags
rem straight to this computer's DEFAULT printer, without showing the print window each time.
rem Start SundayTag first (Start SundayTag (Windows).bat), then double-click this file.

set "URL=http://localhost:3000/#/print-station"
set "PROFILE=%LOCALAPPDATA%\SundayTag\PrintStation"

where curl >nul 2>nul
if errorlevel 1 goto findbrowser
curl -s -o nul http://localhost:3000/api/me
if errorlevel 1 goto notrunning

:findbrowser
set "BROWSER="
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "BROWSER=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not defined BROWSER if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "BROWSER=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not defined BROWSER if exist "%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe" set "BROWSER=%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"
if not defined BROWSER if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "BROWSER=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined BROWSER if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "BROWSER=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if not defined BROWSER goto nobrowser

rem A separate browser profile, so the silent-printing setting applies even if Chrome is already open.
start "" "%BROWSER%" --user-data-dir="%PROFILE%" --kiosk-printing --no-first-run --no-default-browser-check --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --app="%URL%"
exit /b

:notrunning
echo.
echo  SundayTag isn't running yet. Double-click "Start SundayTag (Windows).bat" first,
echo  wait for the black window to say it is running, then double-click this file again.
echo.
pause
exit /b

:nobrowser
echo.
echo  The print station needs Google Chrome (or Microsoft Edge), and neither was found.
echo  Install Chrome from the page that opens, then double-click this file again.
echo.
start https://www.google.com/chrome/
pause
exit /b
