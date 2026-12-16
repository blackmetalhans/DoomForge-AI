@echo off
title DoomForge AI v4.0 — Web Studio 3D (http://127.0.0.1:8080)
cd /d "%~dp0"

powershell -NoProfile -Command "try { $c = New-Object System.Net.Sockets.TcpClient('127.0.0.1', 8080); $c.Close(); exit 0 } catch { exit 1 }"
if errorlevel 1 (
    echo Iniciando servidor DoomForge AI SSOT en puerto 8080...
    start "DoomForge AI SSOT Server (8080)" /min cmd /c "node server_tas.mjs"
    timeout /t 2 /nobreak >nul
)

start "" "http://127.0.0.1:8080"
