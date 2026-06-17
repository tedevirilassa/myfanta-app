<#
.SYNOPSIS
    Chiude un task Git: fa commit di tutte le modifiche, torna su master,
    fa merge del branch di lavoro e lo cancella.

.PARAMETER TaskName
    Nome del task (deve corrispondere a quello usato in git-open-task.ps1).

.PARAMETER CommitMessage
    Messaggio di commit. Se omesso, viene chiesto interattivamente.

.PARAMETER BaseBranch
    Branch di destinazione del merge. Default: master

.PARAMETER NoDelete
    Se specificato, non cancella il branch di lavoro dopo il merge.

.EXAMPLE
    .\scripts\git-close-task.ps1 -TaskName fix-contratti
    .\scripts\git-close-task.ps1 -TaskName fix-contratti -CommitMessage "Fix: contratti pluriennali corretti"
    .\scripts\git-close-task.ps1 -TaskName fix-contratti -NoDelete
#>

param(
    [Parameter(Mandatory = $true)]
    [string]$TaskName,

    [string]$CommitMessage = "",

    [string]$BaseBranch = "master",

    [switch]$NoDelete
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$workBranch = "task/${TaskName}"

Write-Host ""
Write-Host "=== git-close-task ===" -ForegroundColor Cyan
Write-Host "  Task       : $TaskName"
Write-Host "  Work       : $workBranch"
Write-Host "  Destinaz.  : $BaseBranch"
Write-Host ""

# 1. Verifica di essere sul branch di lavoro corretto
$currentBranch = git branch --show-current
if ($currentBranch -ne $workBranch) {
    Write-Host "[WARN] Sei su '$currentBranch', non su '$workBranch'." -ForegroundColor Yellow
    $confirm = Read-Host "Vuoi spostarti su '$workBranch' e continuare? (s/N)"
    if ($confirm -notmatch "^[sS]$") {
        Write-Host "Operazione annullata." -ForegroundColor Red
        exit 1
    }
    git checkout $workBranch
    if ($LASTEXITCODE -ne 0) { Write-Host "ERRORE: impossibile spostarsi su '$workBranch'." -ForegroundColor Red; exit 1 }
}

# 2. Controlla se ci sono modifiche da committare
$status = git status --porcelain
if ($status) {
    Write-Host "[1/5] Modifiche da committare:" -ForegroundColor Green
    git status --short

    # Chiedi messaggio di commit se non fornito
    if (-not $CommitMessage) {
        $CommitMessage = Read-Host "  Messaggio di commit"
        if (-not $CommitMessage) {
            $CommitMessage = "task($TaskName): lavori completati"
        }
    }

    git add --all
    if ($LASTEXITCODE -ne 0) { Write-Host "ERRORE: git add fallito." -ForegroundColor Red; exit 1 }

    git commit -m $CommitMessage
    if ($LASTEXITCODE -ne 0) { Write-Host "ERRORE: git commit fallito." -ForegroundColor Red; exit 1 }

    Write-Host "  Commit eseguito: $CommitMessage" -ForegroundColor Cyan
} else {
    Write-Host "[1/5] Nessuna modifica da committare." -ForegroundColor DarkGray
}

# 3. Torna su master
Write-Host "[2/5] Checkout su '$BaseBranch'..." -ForegroundColor Green
git checkout $BaseBranch
if ($LASTEXITCODE -ne 0) { Write-Host "ERRORE: impossibile spostarsi su '$BaseBranch'." -ForegroundColor Red; exit 1 }

# 4. Merge del branch di lavoro in master (no fast-forward, conserva storia)
Write-Host "[3/5] Merge '$workBranch' -> '$BaseBranch'..." -ForegroundColor Green
git merge --no-ff $workBranch -m "Merge task/$TaskName in $BaseBranch"
if ($LASTEXITCODE -ne 0) {
    Write-Host ""
    Write-Host "ERRORE: merge fallito. Risolvi i conflitti manualmente, poi:" -ForegroundColor Red
    Write-Host "  git merge --continue" -ForegroundColor Yellow
    Write-Host "  git branch -d $workBranch" -ForegroundColor Yellow
    exit 1
}

# 5. Cancella il branch di lavoro (locale)
if (-not $NoDelete) {
    Write-Host "[4/5] Cancello branch di lavoro '$workBranch'..." -ForegroundColor Green
    git branch -d $workBranch
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[WARN] Impossibile cancellare '$workBranch' con -d (branch non fully merged?)." -ForegroundColor Yellow
        $force = Read-Host "  Forzare cancellazione con -D? (s/N)"
        if ($force -match "^[sS]$") {
            git branch -D $workBranch
        }
    }
} else {
    Write-Host "[4/5] Branch '$workBranch' conservato (flag -NoDelete attivo)." -ForegroundColor DarkGray
}

# 6. Riepilogo finale
Write-Host ""
Write-Host "[5/5] Task '$TaskName' chiuso con successo!" -ForegroundColor Green
Write-Host "  Branch attivo   : $(git branch --show-current)" -ForegroundColor Cyan
Write-Host ""
Write-Host "Branch locali attuali:" -ForegroundColor DarkGray
git branch
Write-Host ""
