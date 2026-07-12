<#
.SYNOPSIS
    Chiude un task Git: merge di task/<TaskName> in main, pulizia branch,
    e push opzionale su upstream (tedevirilassa/myfanta-app).
    In modalità OFFLINE tutto rimane locale.

.PARAMETER TaskName
    Nome del task (stesso usato in git-open-task.ps1).

.PARAMETER BaseBranch
    Branch di destinazione del merge. Default: main

.PARAMETER Push
    Se specificato, fa il push di main su upstream dopo il merge.

.PARAMETER SquashMessage
    Se specificato, fa uno squash di tutti i commit del task in uno solo
    con questo messaggio. Se omesso, fa un merge normale (--no-ff).

.PARAMETER KeepBranch
    Se specificato, NON elimina il branch task/<TaskName> dopo il merge.

.EXAMPLE
    .\scripts\git-close-task.ps1 -TaskName fix-contratti
    .\scripts\git-close-task.ps1 -TaskName fix-contratti -Push
    .\scripts\git-close-task.ps1 -TaskName fix-contratti -SquashMessage "fix: corregge gestione contratti" -Push
#>

param(
    [Parameter(Mandatory = $true)]
    [string]$TaskName,

    [string]$BaseBranch = "main",

    [switch]$Push,

    [string]$SquashMessage,

    [switch]$KeepBranch
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$workBranch = "task/${TaskName}"

Write-Host ""
Write-Host "=== git-close-task (offline) ===" -ForegroundColor Cyan
Write-Host "  Task       : $TaskName"
Write-Host "  Branch     : $workBranch"
Write-Host "  Merge in   : $BaseBranch"
Write-Host "  Push       : $(if ($Push) { 'SI -> upstream' } else { 'NO (solo locale)' })"
Write-Host "  Squash     : $(if ($SquashMessage) { $SquashMessage } else { 'NO (merge --no-ff)' })"
Write-Host ""

# 1. Verifica che il branch di lavoro esista
$existing = git branch --list $workBranch
if (-not $existing) {
    Write-Host "ERRORE: Il branch '$workBranch' non esiste." -ForegroundColor Red
    Write-Host "Branch disponibili:" -ForegroundColor Yellow
    git branch
    exit 1
}

# 2. Verifica modifiche non committate sul branch di lavoro
$currentBranch = git branch --show-current
if ($currentBranch -ne $workBranch) {
    git checkout $workBranch
    if ($LASTEXITCODE -ne 0) { Write-Host "ERRORE: impossibile spostarsi su '$workBranch'." -ForegroundColor Red; exit 1 }
}

$status = git status --porcelain
if ($status) {
    Write-Host "[WARN] Ci sono modifiche non committate su '$workBranch':" -ForegroundColor Yellow
    git status --short
    $confirm = Read-Host "Vuoi committarle tutte ora con messaggio automatico? (s/N)"
    if ($confirm -match "^[sS]$") {
        git add -A
        git commit -m "wip: salvataggio automatico prima di chiudere task $TaskName"
        if ($LASTEXITCODE -ne 0) { Write-Host "ERRORE: commit fallito." -ForegroundColor Red; exit 1 }
    } else {
        Write-Host "Operazione annullata. Committa o fai stash prima di chiudere." -ForegroundColor Red
        exit 1
    }
}

# 3. Mostra i commit del task rispetto a base
Write-Host ""
Write-Host "Commit nel task rispetto a '$BaseBranch':" -ForegroundColor DarkGray
git log --oneline "$BaseBranch..$workBranch"
Write-Host ""

# 4. Torna su BaseBranch e fa il merge
Write-Host "[1/3] Checkout su '$BaseBranch'..." -ForegroundColor Green
git checkout $BaseBranch
if ($LASTEXITCODE -ne 0) { Write-Host "ERRORE: impossibile spostarsi su '$BaseBranch'." -ForegroundColor Red; exit 1 }

if ($SquashMessage) {
    # Squash: tutti i commit del task diventano uno solo
    Write-Host "[2/3] Merge con squash da '$workBranch'..." -ForegroundColor Green
    git merge --squash $workBranch
    if ($LASTEXITCODE -ne 0) { Write-Host "ERRORE: merge --squash fallito." -ForegroundColor Red; exit 1 }
    git commit -m $SquashMessage
    if ($LASTEXITCODE -ne 0) { Write-Host "ERRORE: commit squash fallito." -ForegroundColor Red; exit 1 }
} else {
    # Merge normale con commit di merge esplicito
    Write-Host "[2/3] Merge --no-ff da '$workBranch'..." -ForegroundColor Green
    git merge --no-ff $workBranch -m "merge: task/$TaskName in $BaseBranch"
    if ($LASTEXITCODE -ne 0) {
        Write-Host "ERRORE: merge fallito. Risolvi i conflitti e riprova." -ForegroundColor Red
        Write-Host "  Dopo aver risolto: git merge --continue" -ForegroundColor Yellow
        exit 1
    }
}

# 5. Elimina il branch di lavoro (il backup rimane)
if (-not $KeepBranch) {
    Write-Host "[3/3] Elimino branch di lavoro '$workBranch'..." -ForegroundColor Green
    git branch -d $workBranch
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[WARN] Impossibile eliminare '$workBranch' (forse non completamente mergiato). Usa: git branch -D $workBranch" -ForegroundColor Yellow
    }
} else {
    Write-Host "[3/3] Branch '$workBranch' mantenuto (-KeepBranch)." -ForegroundColor DarkGray
}

# 6. Push su upstream (opzionale)
if ($Push) {
    Write-Host ""
    Write-Host "Push di '$BaseBranch' su upstream (tedevirilassa/myfanta-app)..." -ForegroundColor Green
    git push upstream $BaseBranch
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERRORE] Push fallito. Controlla la connessione o le credenziali." -ForegroundColor Red
        Write-Host "  Per riprovare: git push upstream $BaseBranch" -ForegroundColor Yellow
        exit 1
    }
    Write-Host "Push completato." -ForegroundColor Green
} else {
    Write-Host ""
    Write-Host "  Modifiche solo locali. Per pubblicare:" -ForegroundColor DarkGray
    Write-Host "  git push upstream $BaseBranch" -ForegroundColor DarkGray
    Write-Host "  oppure: .\scripts\git-close-task.ps1 -TaskName $TaskName -Push" -ForegroundColor DarkGray
}

# 7. Riepilogo branch di backup presenti + pulizia vecchi (mantieni ultimi 10)
Write-Host ""
Write-Host "=== Chiusura completata! ===" -ForegroundColor Green
Write-Host "  Branch attivo : $(git branch --show-current)" -ForegroundColor Cyan
Write-Host ""

$backupBranches = @(git branch --list "backup/*" | ForEach-Object { $_.Trim() } | Sort-Object)

Write-Host "Backup locali salvati ($($backupBranches.Count)):" -ForegroundColor DarkGray
$backupBranches | ForEach-Object { Write-Host "  $_" }

$maxBackup = 10
if ($backupBranches.Count -gt $maxBackup) {
    $toDelete = @($backupBranches | Select-Object -First ($backupBranches.Count - $maxBackup))
    Write-Host ""
    Write-Host "Pulizia backup: rimuovo i $($toDelete.Count) più vecchi (tengo gli ultimi $maxBackup)..." -ForegroundColor Yellow
    foreach ($b in $toDelete) {
        git branch -D $b | Out-Null
        if ($LASTEXITCODE -eq 0) {
            Write-Host "  Eliminato: $b" -ForegroundColor DarkGray
        } else {
            Write-Host "  [WARN] Impossibile eliminare: $b" -ForegroundColor Yellow
        }
    }
}

Write-Host ""
