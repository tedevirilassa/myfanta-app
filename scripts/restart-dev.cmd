@echo off
REM Riavvia il server dev sulla porta 3000 (si rieleva ad admin se necessario).
REM Uso: clic destro -> "Esegui come amministratore" (o doppio clic: chiederà i privilegi)
title Restart Dev (porta 3000)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0restart-dev.ps1"
