@echo off
REM Pulisce i processi zombie sulla porta 3000 e riavvia PM2 (si rieleva ad admin se necessario).
REM Uso: doppio click su questo file (chiederà i privilegi) oppure "Esegui come amministratore"
title Cleanup Porta 3000 + PM2 Restart
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0cleanup-port.ps1"
