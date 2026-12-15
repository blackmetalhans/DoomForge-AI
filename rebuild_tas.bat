@echo off
if defined EMSDK (
    call "%EMSDK%\emsdk_env.bat"
) else if exist "%USERPROFILE%\emsdk\emsdk_env.bat" (
    call "%USERPROFILE%\emsdk\emsdk_env.bat"
)
cd /d "%~dp0build"
ninja chocolate-doom
