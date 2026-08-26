<#
.SYNOPSIS
  Pulisce i processi zombie sulla porta 3000 e riavvia l'app via PM2.

.DESCRIPTION
  1. Si rieleva ad amministratore se necessario (i processi zombie girano nella
     sessione Servizi come SYSTEM e non sono terminabili da un terminale normale)
  2. Termina tutti i processi in ascolto sulla porta 3000 e la loro catena
     (npm/nodemon/CMD), evitando di uccidere la finestra corrente
  3. Attende che la porta si liberi, terminando eventuali re-spawn
  4. Riavvia PM2 (myfanta-app) e salva lo stato

.NOTES
  - Uso: doppio click su scripts\cleanup-port.cmd  (oppure "Esegui come amministratore")
  - Dopo il riavvio l'app carica il codice aggiornato (nuove rotte/controller).
#>

# ── Configurazione ──────────────────────────────────────────────────────────
$Port        = 3000
$AppName     = 'myfanta-app'
$ProjectPath = Split-Path -Parent $PSScriptRoot   # = C:\Users\fantauser\fantaprod
if (-not (Test-Path (Join-Path $ProjectPath 'package.json'))) {
    $ProjectPath = 'C:\Users\fantauser\fantaprod' # fallback fisso
}

# ── 1. Self-elevation (per taskkill servono privilegi admin) ────────────────
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
$isAdmin   = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (-not $isAdmin) {
    Write-Host '[!] Servono privilegi di amministratore: riavvio elevato...' -ForegroundColor Yellow
    try {
        $elev = Start-Process powershell.exe -Verb RunAs -PassThru -ArgumentList @(
            '-NoProfile', '-ExecutionPolicy', 'Bypass',
            '-File', "`"$PSCommandPath`""
        )
        if (-not $elev) { throw 'Elevazione annullata dall utente' }
    } catch {
        Write-Host "[X] Impossibile elevare i privilegi: $($_.Exception.Message)" -ForegroundColor Red
        exit 1
    }
    exit 0   # il lavoro vero gira nella nuova finestra elevata
}

# ── Helpers ──────────────────────────────────────────────────────────────────
function Get-ListenPids([int]$Port) {
    $pids = @()
    try {
        $pids = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop |
                  Select-Object -ExpandProperty OwningProcess -Unique)
    } catch {
        $lines = netstat -ano | Select-String ":${Port}\s+.*LISTENING"
        foreach ($l in $lines) {
            $tok = $l.Line.Trim() -split '\s+'
            if ($tok.Count -ge 5 -and $tok[-1] -match '^\d+$') { $pids += [int]$tok[-1] }
        }
        $pids = @($pids | Select-Object -Unique)
    }
    return @($pids | Where-Object { $_ -gt 0 })
}

function Get-AppChain([int]$StartPid) {
    $chain = @(); $seen = @{}; $cur = $StartPid
    for ($i = 0; $i -lt 20 -and $cur -gt 0; $i++) {
        if ($seen.ContainsKey($cur)) { break }
        $seen[$cur] = $true
        $chain += $cur
        $p = Get-CimInstance Win32_Process -Filter "ProcessId = $cur" -ErrorAction SilentlyContinue
        if (-not $p) { break }
        if ($p.Name -notmatch '^(node|npm|cmd)$') { break }  # stop alla catena applicativa
        $cur = [int]$p.ParentProcessId
    }
    return $chain
}

# PID della finestra corrente + antenati -> MAI ucciderli
$doNotKill = @{}
$cur = $PID
for ($i = 0; $i -lt 20 -and $cur -gt 0; $i++) {
    $doNotKill[$cur] = $true
    $p = Get-CimInstance Win32_Process -Filter "ProcessId = $cur" -ErrorAction SilentlyContinue
    if (-not $p) { break }
    $cur = [int]$p.ParentProcessId
}

function Stop-PortProcesses([int]$Port) {
    $listeners = Get-ListenPids $Port
    if ($listeners.Count -eq 0) {
        Write-Host "[i] Nessun processo in ascolto sulla porta $Port." -ForegroundColor Green
        return
    }
    foreach ($l in $listeners) {
        $chain = Get-AppChain $l
        # Uccidi dal piu in alto (npm/nodemon) al piu in basso (server):
        # cosi nodemon non ha il tempo di riavviare il server.
        for ($i = $chain.Count - 1; $i -ge 0; $i--) {
            $pidN = $chain[$i]
            if ($doNotKill.ContainsKey($pidN)) { continue }
            $info = Get-Process -Id $pidN -ErrorAction SilentlyContinue
            $name = if ($info) { $info.ProcessName } else { '?' }
            Write-Host "[x] Termino PID $pidN ($name)..." -ForegroundColor Yellow
            taskkill /PID $pidN /F 2>&1 | Out-Host
        }
    }
    # Attendi che la porta si liberi (max 20 s), terminando eventuali re-spawn
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
        $still = Get-ListenPids $Port
        if ($still.Count -eq 0) { break }
        foreach ($pidN in $still) {
            if ($doNotKill.ContainsKey($pidN)) { continue }
            taskkill /PID $pidN /F 2>&1 | Out-Host
        }
        Start-Sleep -Milliseconds 600
    }
    if ((Get-ListenPids $Port).Count -gt 0) {
        Write-Host "[!] La porta $Port e' ancora occupata da un processo non terminabile." -ForegroundColor Red
    } else {
        Write-Host "[OK] Porta $Port libera." -ForegroundColor Green
    }
}

# ── 2. Termina i processi zombie sulla porta 3000 ────────────────────────────
Write-Host "[>] Cerco processi in ascolto sulla porta $Port..." -ForegroundColor Cyan
Stop-PortProcesses $Port

# ── 3. Riavvia PM2 (myfanta-app) ────────────────────────────────────────────
Set-Location $ProjectPath
Write-Host "[>>] Riavvio PM2 ($AppName) in $ProjectPath ..." -ForegroundColor Green

# Rileva se l'app esiste in PM2 (evita ConvertFrom-Json: duplica le chiavi su PS 5.1)
$pidOut = (pm2 pid $AppName 2>$null | Out-String).Trim()
$found  = $pidOut -match '^\d+$' -and [int]$pidOut -gt 0
if ($found) {
    pm2 restart $AppName
} else {
    pm2 start src/server.js --name $AppName
}
pm2 save
Start-Sleep -Seconds 4

# ── 4. Verifica finale ───────────────────────────────────────────────────────
pm2 status
$listen = Get-ListenPids $Port
if ($listen.Count -gt 0) {
        Write-Host "[OK] App in ascolto sulla porta $Port (PID $($listen -join ', '))." -ForegroundColor Green
} else {
    Write-Host "[!] Nessun processo in ascolto sulla porta $Port - controlla i log PM2." -ForegroundColor Red
}

Write-Host "`nOperazione completata. Premi Invio per chiudere." -ForegroundColor DarkGray
Read-Host | Out-Null
exit 0
