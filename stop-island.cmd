@echo off
rem English alias for 停止灵动岛.cmd
chcp 65001 >nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0stop-island.ps1"
timeout /t 1 >nul
