<#
.SYNOPSIS
    Apre un nuovo task Git in modalità OFFLINE.
    Crea un branch snapshot (backup) e un branch di lavoro da main.
    Tutto rimane locale su fantaserver; nessun push automatico.
    Per pubblicare su tedevirilassa/myfanta-app usa git-push-upstream.ps1
    oppure il flag -PushBackup.

.PARAMETER TaskName
    Nome del task, senza spazi (es. "fix-contratti").

.PARAMETER BaseBranch
    Branch di partenza. Default: main

.PARAMETER PushBackup
    Se specificato, fa anche il push del branch di backup su upstream.

.EXAMPLE
    .\scripts\git-open-task.ps1 -TaskName fix-contratti
    .\scripts\git-open-task.ps1 -TaskName feature-rinnovi -BaseBranch main
#>

param(
    [Parameter(Mandatory = $true)]
    [string]$TaskName,

    [string]$BaseBranch = "main",

    [switch]$PushBackup
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$date         = Get-Date -Format "yyyy-MM-dd"
$backupBranch = "backup/${date}_${TaskName}"
$workBranch   = "task/${TaskName}"

Write-Host ""
Write-Host "=== git-open-task (offline) ===" -ForegroundColor Cyan
Write-Host "  Task       : $TaskName"
Write-Host "  Base       : $BaseBranch"
Write-Host "  Backup     : $backupBranch"
Write-Host "  Lavoro     : $workBranch"
Write-Host "  Modalità   : OFFLINE (nessun push automatico)"
Write-Host ""

# 0. Verifica che il task non sia già aperto
$existing = git branch --list $workBranch
if ($existing) {
    Write-Host "[WARN] Il branch '$workBranch' esiste già." -ForegroundColor Yellow
    $confirm = Read-Host "Vuoi spostarti su di esso senza ricrearlo? (s/N)"
    if ($confirm -match "^[sS]$") {
        git checkout $workBranch
        Write-Host "Branch attivo: $(git branch --show-current)" -ForegroundColor Cyan
        exit 0
    } else {
        Write-Host "Operazione annullata." -ForegroundColor Red
        exit 1
    }
}

# 1. Verifica modifiche non committate
$status = git status --porcelain
if ($status) {
    Write-Host "[WARN] Ci sono modifiche non committate sul branch corrente:" -ForegroundColor Yellow
    git status --short
    $confirm = Read-Host "Vuoi continuare lo stesso? (s/N)"
    if ($confirm -notmatch "^[sS]$") {
        Write-Host "Operazione annullata." -ForegroundColor Red
        exit 1
    }
}

# 2. Aggiorna il branch base da upstream (se online) - silenzioso se offline
Write-Host "[1/4] Checkout su '$BaseBranch'..." -ForegroundColor Green
git checkout $BaseBranch
if ($LASTEXITCODE -ne 0) { Write-Host "ERRORE: impossibile spostarsi su '$BaseBranch'." -ForegroundColor Red; exit 1 }

Write-Host "[1/4] Provo a sincronizzare '$BaseBranch' da upstream (skippato se offline)..." -ForegroundColor DarkGray
$pullResult = git pull upstream $BaseBranch 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Host "  [skip] Pull da upstream non riuscito (probabilmente offline) - ok." -ForegroundColor DarkGray
} else {
    Write-Host "  [ok] '$BaseBranch' aggiornato da upstream." -ForegroundColor DarkGray
}

# 3. Crea branch di backup (snapshot di main in questo momento)
Write-Host "[2/4] Creo branch di backup '$backupBranch'..." -ForegroundColor Green
git branch $backupBranch
if ($LASTEXITCODE -ne 0) { Write-Host "ERRORE: impossibile creare il branch di backup." -ForegroundColor Red; exit 1 }

# 4. Crea branch di lavoro
Write-Host "[3/4] Creo branch di lavoro '$workBranch'..." -ForegroundColor Green
git checkout -b $workBranch
if ($LASTEXITCODE -ne 0) { Write-Host "ERRORE: impossibile creare il branch di lavoro." -ForegroundColor Red; exit 1 }

# 5. Push del backup su upstream (opzionale)
if ($PushBackup) {
    Write-Host "[4/4] Push del backup su upstream..." -ForegroundColor Green
    git push upstream $backupBranch
    if ($LASTEXITCODE -ne 0) { Write-Host "[WARN] Push del backup fallito." -ForegroundColor Yellow }
} else {
    Write-Host "[4/4] Backup solo locale (usa -PushBackup per salvarlo su upstream)." -ForegroundColor DarkGray
}

Write-Host ""
Write-Host "=== Pronto! ===" -ForegroundColor Green
Write-Host "  Branch attivo : $(git branch --show-current)" -ForegroundColor Cyan
Write-Host "  Backup locale : $backupBranch" -ForegroundColor Cyan
Write-Host ""
Write-Host "Comandi utili:" -ForegroundColor DarkGray
Write-Host "  git add -A ; git commit -m 'descrizione'"
Write-Host "  .\scripts\git-close-task.ps1 -TaskName $TaskName          # merge in main"
Write-Host "  .\scripts\git-close-task.ps1 -TaskName $TaskName -Push    # merge + push upstream"
Write-Host ""
