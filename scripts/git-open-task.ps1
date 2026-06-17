<#
.SYNOPSIS
    Apre un nuovo task Git: crea un branch di backup (snapshot di master) e
    un branch di lavoro, poi si sposta su quest'ultimo.

.PARAMETER TaskName
    Nome del task (senza spazi, es. "fix-contratti" o "feature-rinnovi").

.PARAMETER BaseBranch
    Branch di partenza. Default: master

.EXAMPLE
    .\scripts\git-open-task.ps1 -TaskName fix-contratti
    .\scripts\git-open-task.ps1 -TaskName feature-rinnovi -BaseBranch master
#>

param(
    [Parameter(Mandatory = $true)]
    [string]$TaskName,

    [string]$BaseBranch = "master"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$date        = Get-Date -Format "yyyy-MM-dd"
$backupBranch = "backup/${date}_${TaskName}"
$workBranch   = "task/${TaskName}"

Write-Host ""
Write-Host "=== git-open-task ===" -ForegroundColor Cyan
Write-Host "  Task       : $TaskName"
Write-Host "  Base       : $BaseBranch"
Write-Host "  Backup     : $backupBranch"
Write-Host "  Work       : $workBranch"
Write-Host ""

# 1. Verifica che non ci siano modifiche non committate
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

# 2. Spostati sul branch base
Write-Host "[1/4] Checkout su '$BaseBranch'..." -ForegroundColor Green
git checkout $BaseBranch
if ($LASTEXITCODE -ne 0) { Write-Host "ERRORE: impossibile spostarsi su '$BaseBranch'." -ForegroundColor Red; exit 1 }

# 3. Crea branch di backup (snapshot di master in questo momento)
Write-Host "[2/4] Creo branch di backup '$backupBranch'..." -ForegroundColor Green
git branch $backupBranch
if ($LASTEXITCODE -ne 0) { Write-Host "ERRORE: impossibile creare il branch di backup." -ForegroundColor Red; exit 1 }

# 4. Crea branch di lavoro da master
Write-Host "[3/4] Creo branch di lavoro '$workBranch'..." -ForegroundColor Green
git checkout -b $workBranch
if ($LASTEXITCODE -ne 0) { Write-Host "ERRORE: impossibile creare il branch di lavoro." -ForegroundColor Red; exit 1 }

# 5. Conferma
Write-Host ""
Write-Host "[4/4] Tutto pronto!" -ForegroundColor Green
Write-Host "  Branch attivo   : $(git branch --show-current)" -ForegroundColor Cyan
Write-Host "  Backup salvato  : $backupBranch" -ForegroundColor Cyan
Write-Host ""
Write-Host "Per chiudere il task quando hai finito:" -ForegroundColor DarkGray
Write-Host "  .\scripts\git-close-task.ps1 -TaskName $TaskName" -ForegroundColor DarkGray
Write-Host ""
