# scripts/backup-code.ps1
# Backup giornaliero del codice sorgente → G:\Il mio Drive\Danilo\portale fantamanager\backup\codice
# Crea uno zip con data, esclude file non necessari al funzionamento, mantiene ultimi 30 giorni.
#
# Uso manuale: .\scripts\backup-code.ps1
# Task Scheduler: powershell -NonInteractive -File "C:\Users\fantauser\fantaprod\scripts\backup-code.ps1"

param(
    [string]$Source      = "C:\Users\fantauser\fantaprod",
    [string]$Destination = "G:\Il mio Drive\Danilo\portale fantamanager\backup\codice",
    [int]$KeepDays       = 30
)

$ErrorActionPreference = "Stop"

# Cartelle/file da escludere (relativi alla root del progetto)
$EXCLUDE_DIRS = @(
    'node_modules', '.git', 'logs', 'backups', 'exports',
    'generated', 'whatsapp-session', '0', 'chromium-1217',
    'scripts\_archivio'
)
$EXCLUDE_EXTENSIONS = @('.zip', '.tar', '.gz', '.log')
$EXCLUDE_FILES = @('out.txt', 'err.txt', '.env', '.env.local')

# ─── Setup ───────────────────────────────────────────────────────────────────

$date    = Get-Date -Format "yyyy-MM-dd"
$zipName = "backup-codice-$date.zip"
$tmpZip  = Join-Path $env:TEMP $zipName
$destZip = Join-Path $Destination $zipName

if (-not (Test-Path $Destination)) {
    New-Item -ItemType Directory -Path $Destination -Force | Out-Null
}

# ─── Raccolta file da includere ───────────────────────────────────────────────

Add-Type -AssemblyName System.IO.Compression.FileSystem

Write-Host "[backup-code] Raccolta file da $Source ..."

function Get-IncludedFiles([string]$dir) {
    # Scorre la directory escludendo le cartelle nella blacklist
    $items = Get-ChildItem -Path $dir -ErrorAction SilentlyContinue
    foreach ($item in $items) {
        $rel = $item.FullName.Substring($Source.Length).TrimStart('\')
        $skip = $false
        foreach ($excl in $EXCLUDE_DIRS) {
            if ($rel -eq $excl -or $rel -like "$excl\*") { $skip = $true; break }
        }
        if ($skip) { continue }
        if ($item.PSIsContainer) {
            Get-IncludedFiles $item.FullName
        } else {
            if ($EXCLUDE_EXTENSIONS -notcontains $item.Extension.ToLower() -and
                $EXCLUDE_FILES -notcontains $item.Name) {
                $item
            }
        }
    }
}

$allFiles = Get-IncludedFiles $Source

Write-Host "[backup-code] $($allFiles.Count) file da comprimere."

# ─── Creazione zip ────────────────────────────────────────────────────────────

if (Test-Path $tmpZip) { Remove-Item $tmpZip -Force }

$zip = [System.IO.Compression.ZipFile]::Open($tmpZip, 'Create')
try {
    foreach ($file in $allFiles) {
        $entryName = $file.FullName.Substring($Source.Length).TrimStart('\').Replace('\', '/')
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $zip, $file.FullName, $entryName,
            [System.IO.Compression.CompressionLevel]::Optimal
        ) | Out-Null
    }
} finally {
    $zip.Dispose()
}

$sizeMB = [math]::Round((Get-Item $tmpZip).Length / 1MB, 2)
Write-Host "[backup-code] Zip creato: $sizeMB MB"

# ─── Copia nella destinazione ─────────────────────────────────────────────────

Copy-Item $tmpZip $destZip -Force
Remove-Item $tmpZip -Force
Write-Host "[backup-code] Salvato in: $destZip"

# ─── Pulizia backup vecchi ────────────────────────────────────────────────────

$cutoff = (Get-Date).AddDays(-$KeepDays)
$old = Get-ChildItem -Path $Destination -Filter "backup-codice-*.zip" |
       Where-Object { $_.LastWriteTime -lt $cutoff }

foreach ($f in $old) {
    Remove-Item $f.FullName -Force
    Write-Host "[backup-code] Rimosso vecchio backup: $($f.Name)"
}

Write-Host "[backup-code] Completato. Backup attivi: $((Get-ChildItem $Destination -Filter 'backup-codice-*.zip').Count)"
