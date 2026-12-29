@echo off
title AMPS-SM Windows Desktop EXE Builder
echo ============================================================
echo   AMPS-SM Dairy ERP - Windows Desktop (.EXE) Local Builder
echo ============================================================
where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js 20 LTS not found. Install from https://nodejs.org/
  pause
  exit /b 1
)
echo [1/2] Installing dependencies and rebuilding serialport...
call npm install
if errorlevel 1 (
  echo [ERROR] npm install failed.
  pause
  exit /b 1
)
echo [2/2] Building Setup and Portable .EXE files...
call npm run dist
if errorlevel 1 (
  echo [ERROR] Build failed.
  pause
  exit /b 1
)
echo.
echo [SUCCESS] Check the dist\ folder for:
dir /b dist\*.exe
pause
