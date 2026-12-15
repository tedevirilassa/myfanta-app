// src/jobs/offline-dump.job.js
// Ogni giorno alle 00:01 (Europe/Rome) crea un file Excel offline_YYYYMMDD.xlsx
// in exports/ (radice progetto) e lo copia su Google Drive quando disponibile;
// tre fogli:
//   1. Situazione Patrimoniale  — dati classifica
//   2. Rose                     — rose di tutti i presidenti
//   3. Liberi                   — giocatori active=true, availability=available, senza contratto valido
'use strict';

const cron   = require('node-cron');
const path   = require('path');
const fs     = require('fs');
const ExcelJS = require('exceljs');
const prisma  = require('../lib/prisma');
const parametriService = require('../services/parametri.service');

// Google Drive Desktop gira nella sessione utente interattiva: di notte (quando gira
// il cron) può non essere montato. Il dump viene quindi sempre salvato in exports/
// (radice progetto) e copiato su Drive appena la cartella Drive è raggiungibile.
// La radice può essere "G:\My Drive" oppure "G:\Il mio Drive" (nome localizzato).
const DRIVE_ROOTS = ['G:\\My Drive', 'G:\\Il mio Drive'];
const LOCAL_EXPORTS_DIR = path.join(__dirname, '..', '..', 'exports');
const MAX_DUMP_FILES = 15;

function _resolveDriveDir() {
  if (process.env.OFFLINE_DUMP_DIR) return process.env.OFFLINE_DUMP_DIR;
  const root = DRIVE_ROOTS.find(r => fs.existsSync(r));
  if (root) return path.join(root, 'Danilo', 'portale fantamanager', 'xsls dump');
  return null;
}

function _resolveExportsDir() {
  return _resolveDriveDir() || LOCAL_EXPORTS_DIR;
}

// Rotazione identica ai log: tiene solo gli ultimi MAX_DUMP_FILES dump (per data nel nome)
// ed elimina i più vecchi.
function _rotateDumps(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir)
    .filter(f => /^offline_\d{8}\.xlsx$/.test(f))
    .sort();
  const daEliminare = files.slice(0, Math.max(0, files.length - MAX_DUMP_FILES));
  for (const f of daEliminare) {
    try {
      fs.unlinkSync(path.join(dir, f));
      console.log('[offline-dump] Rotazione: rimosso ' + f);
    } catch (err) {
      console.warn('[offline-dump] Rotazione: impossibile rimuovere ' + f + ': ' + err.message);
    }
  }
  return daEliminare;
}

// Copia su Drive tutti i dump locali non ancora presenti nella cartella Drive.
async function _syncDumpsToDrive() {
  const driveDir = _resolveDriveDir();
  if (!driveDir) return { synced: 0, reason: 'Drive non disponibile' };
  if (!fs.existsSync(LOCAL_EXPORTS_DIR)) return { synced: 0 };
  const files = fs.readdirSync(LOCAL_EXPORTS_DIR).filter(f => /^offline_\d{8}\.xlsx$/.test(f)).sort();
  if (!files.length) return { synced: 0 };
  if (!fs.existsSync(driveDir)) fs.mkdirSync(driveDir, { recursive: true });
  let synced = 0;
  for (const f of files) {
    const target = path.join(driveDir, f);
    if (fs.existsSync(target)) continue;
    await fs.promises.copyFile(path.join(LOCAL_EXPORTS_DIR, f), target);
    synced++;
    console.log('[offline-dump] Copiato su Drive: ' + f);
  }
  _rotateDumps(driveDir);
  return { synced };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function _pad2(n) { return String(n).padStart(2, '0'); }

function _today() {
  const d = new Date();
  return `${d.getFullYear()}${_pad2(d.getMonth() + 1)}${_pad2(d.getDate())}`;
}

function _headerStyle(bold = true) {
  return {
    font:      { bold },
    fill:      { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } },
    font:      { bold: true, color: { argb: 'FFFFFFFF' } },
    alignment: { vertical: 'middle', horizontal: 'center' },
    border: {
      bottom: { style: 'thin', color: { argb: 'FF000000' } },
    },
  };
}

function _applyHeader(row) {
  row.height = 22;
  row.eachCell(cell => Object.assign(cell, { style: _headerStyle() }));
}

function _autoWidth(sheet) {
  sheet.columns.forEach(col => {
    let max = col.header ? String(col.header).length : 8;
    col.eachCell({ includeEmpty: false }, cell => {
      const len = cell.value != null ? String(cell.value).length : 0;
      if (len > max) max = len;
    });
    col.width = Math.min(max + 2, 40);
  });
}

// ── Fetch classifica ─────────────────────────────────────────────────────────

async function _fetchClassifica() {
  const rawRecords = await prisma.situazioneFinanziaria.findMany({
    orderBy: { patrimonio: 'desc' },
    include: {
      fantaTeam: {
        include: {
          contratti: {
            where: { valido: true },
            select: {
              id: true,
              tipo: true,
              importoOperazione: true,
              giocatore: { select: { id: true, valore: true, eta: true } },
            },
          },
        },
      },
    },
  });

  const rows = rawRecords.map(p => {
    const contratti = p.fantaTeam?.contratti ?? [];
    const seen = new Set();
    let valoreRose = 0, stipendi = 0, montePrestiti = 0;
    let etaSomma = 0, etaCount = 0;

    for (const c of contratti) {
      if (seen.has(c.giocatore.id)) continue;
      seen.add(c.giocatore.id);
      if (c.tipo === 'Acquisto') {
        valoreRose += c.giocatore.valore ? +c.giocatore.valore : 0;
        stipendi   += c.importoOperazione ? +c.importoOperazione : 0;
      } else if (c.tipo === 'Prestito') {
        montePrestiti += c.importoOperazione ? +c.importoOperazione : 0;
      }
      if (c.giocatore.eta != null) { etaSomma += c.giocatore.eta; etaCount++; }
    }

    const crediti    = +p.crediti;
    valoreRose       = Math.round(valoreRose   * 100) / 100;
    stipendi         = Math.round(stipendi     * 100) / 100;
    montePrestiti    = Math.round(montePrestiti* 100) / 100;
    const patrimonio = Math.round((valoreRose + crediti) * 100) / 100;
    const etaMedia   = etaCount > 0 ? Math.round((etaSomma / etaCount) * 100) / 100 : 0;

    return {
      presidente:       p.nomePresidente || '—',
      team:             p.fantaTeam?.nome || '—',
      patrimonio,
      valoreRose,
      crediti,
      giocatoriTesserati: seen.size,
      etaMedia,
      stipendi,
      montePrestiti,
    };
  });

  // Trattative differite → delta crediti
  const trattativeDiff = await prisma.trattativaMercato.findMany({
    where: { stato: 'COMPLETED_DEFERRED' },
    select: { fantaTeamMittenteId: true, fantaTeamRiceventeId: true, importoOfferta: true },
  });
  const deltaCrediti = {};
  for (const t of trattativeDiff) {
    const imp = Number(t.importoOfferta);
    deltaCrediti[t.fantaTeamMittenteId]  = Math.round(((deltaCrediti[t.fantaTeamMittenteId]  ?? 0) - imp) * 100) / 100;
    deltaCrediti[t.fantaTeamRiceventeId] = Math.round(((deltaCrediti[t.fantaTeamRiceventeId] ?? 0) + imp) * 100) / 100;
  }

  // Riattacca deltaCreditiDeferred
  for (let i = 0; i < rawRecords.length; i++) {
    const tid = rawRecords[i].fantaTeam?.id;
    rows[i].deltaCreditiDeferred = tid ? (deltaCrediti[tid] ?? 0) : 0;
  }

  rows.sort((a, b) => b.patrimonio - a.patrimonio);
  return rows;
}

// ── Fetch rose ───────────────────────────────────────────────────────────────

async function _fetchRose() {
  const teams = await prisma.fantaTeam.findMany({
    where: { OR: [{ userId: null }, { user: { isActive: true } }] },
    orderBy: { nome: 'asc' },
    include: {
      user: { select: { nickname: true, email: true } },
      contratti: {
        where: { valido: true },
        include: { giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, eta: true, valore: true } } },
      },
      rosaGiocatori: { select: { giocatoreId: true, categoria: true } },
    },
  });

  const ruoloOrdine = { P: 0, D: 1, C: 2, A: 3 };
  const result = [];

  for (const team of teams) {
    const rosaMap = {};
    team.rosaGiocatori.forEach(r => { rosaMap[r.giocatoreId] = r.categoria; });

    const presidente = team.user?.nickname || team.user?.email || '—';
    const giocatori  = team.contratti.map(c => ({
      presidente,
      team:      team.nome,
      nome:      c.giocatore.nome,
      ruolo:     c.giocatore.ruolo,
      squadra:   c.giocatore.squadra || '—',
      eta:       c.giocatore.eta ?? '',
      valore:    c.giocatore.valore ? +c.giocatore.valore : '',
      categoria: rosaMap[c.giocatore.id] || 'InRosa',
    }));

    giocatori.sort((a, b) =>
      (ruoloOrdine[a.ruolo] ?? 9) - (ruoloOrdine[b.ruolo] ?? 9) || a.nome.localeCompare(b.nome)
    );

    result.push(...giocatori);
  }

  return result;
}

// ── Fetch liberi ─────────────────────────────────────────────────────────────

async function _fetchLiberi() {
  // Giocatori con contratto valido
  const conContratto = await prisma.contratto.findMany({
    where:  { valido: true },
    select: { giocatoreId: true },
    distinct: ['giocatoreId'],
  });
  const idsConContratto = new Set(conContratto.map(c => c.giocatoreId));

  const giocatori = await prisma.giocatore.findMany({
    where: { active: true, availability: 'available' },
    orderBy: [{ ruolo: 'asc' }, { nome: 'asc' }],
    select: { id: true, nome: true, ruolo: true, ruoloEsteso: true, squadra: true, eta: true, valore: true, nazionalita: true },
  });

  return giocatori
    .filter(g => !idsConContratto.has(g.id))
    .map(g => ({
      nome:       g.nome,
      ruolo:      g.ruolo,
      ruoloEsteso: g.ruoloEsteso || '',
      squadra:    g.squadra || '—',
      eta:        g.eta ?? '',
      valore:     g.valore ? +g.valore : '',
      nazionalita: g.nazionalita || '',
    }));
}

// ── Build Excel ───────────────────────────────────────────────────────────────

async function _buildExcel(dateStr) {
  const [classifica, rose, liberi] = await Promise.all([
    _fetchClassifica(),
    _fetchRose(),
    _fetchLiberi(),
  ]);

  const wb = new ExcelJS.Workbook();
  wb.creator   = 'FantaProd';
  wb.created   = new Date();
  wb.modified  = new Date();

  // ── Foglio 1: Situazione Patrimoniale ──────────────────────────────────────
  {
    const ws = wb.addWorksheet('Situazione Patrimoniale');
    ws.columns = [
      { header: '#',                    key: 'pos',               width: 5  },
      { header: 'Presidente',           key: 'presidente',        width: 20 },
      { header: 'Team',                 key: 'team',              width: 22 },
      { header: 'Patrimonio (M€)',      key: 'patrimonio',        width: 16 },
      { header: 'Valore Rosa (M€)',     key: 'valoreRose',        width: 16 },
      { header: 'Crediti (M€)',         key: 'crediti',           width: 14 },
      { header: 'Δ Crediti Differiti',  key: 'deltaCreditiDeferred', width: 18 },
      { header: 'Giocatori',            key: 'giocatoriTesserati',width: 10 },
      { header: 'Età media',            key: 'etaMedia',          width: 10 },
      { header: 'Stipendi (M€)',        key: 'stipendi',          width: 14 },
      { header: 'Prestiti IN (M€)',     key: 'montePrestiti',     width: 15 },
    ];
    _applyHeader(ws.getRow(1));

    classifica.forEach((r, i) => {
      const row = ws.addRow({
        pos:                 i + 1,
        presidente:          r.presidente,
        team:                r.team,
        patrimonio:          r.patrimonio,
        valoreRose:          r.valoreRose,
        crediti:             r.crediti,
        deltaCreditiDeferred: r.deltaCreditiDeferred !== 0 ? r.deltaCreditiDeferred : '',
        giocatoriTesserati:  r.giocatoriTesserati,
        etaMedia:            r.etaMedia,
        stipendi:            r.stipendi,
        montePrestiti:       r.montePrestiti,
      });
      if (i % 2 === 1) {
        row.eachCell(cell => {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F4FA' } };
        });
      }
    });
    ws.autoFilter = 'A1:K1';
  }

  // ── Foglio 2: Rose ────────────────────────────────────────────────────────
  {
    const ws = wb.addWorksheet('Rose');
    ws.columns = [
      { header: 'Presidente', key: 'presidente', width: 18 },
      { header: 'Team',       key: 'team',       width: 22 },
      { header: 'Giocatore',  key: 'nome',       width: 24 },
      { header: 'Ruolo',      key: 'ruolo',      width: 7  },
      { header: 'Squadra',    key: 'squadra',    width: 16 },
      { header: 'Età',        key: 'eta',        width: 6  },
      { header: 'Valore (M€)',key: 'valore',     width: 12 },
      { header: 'Categoria',  key: 'categoria',  width: 12 },
    ];
    _applyHeader(ws.getRow(1));

    rose.forEach((r, i) => {
      const row = ws.addRow(r);
      if (i % 2 === 1) {
        row.eachCell(cell => {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F4FA' } };
        });
      }
    });
    ws.autoFilter = 'A1:H1';
  }

  // ── Foglio 3: Liberi ──────────────────────────────────────────────────────
  {
    const ws = wb.addWorksheet('Liberi');
    ws.columns = [
      { header: 'Giocatore',   key: 'nome',        width: 24 },
      { header: 'Ruolo',       key: 'ruolo',        width: 7  },
      { header: 'Ruolo esteso',key: 'ruoloEsteso',  width: 18 },
      { header: 'Squadra',     key: 'squadra',      width: 16 },
      { header: 'Età',         key: 'eta',          width: 6  },
      { header: 'Valore (M€)', key: 'valore',       width: 12 },
      { header: 'Nazionalità', key: 'nazionalita',  width: 14 },
    ];
    _applyHeader(ws.getRow(1));

    liberi.forEach((r, i) => {
      const row = ws.addRow(r);
      if (i % 2 === 1) {
        row.eachCell(cell => {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F4FA' } };
        });
      }
    });
    ws.autoFilter = 'A1:G1';
  }

  // ── Salva ─────────────────────────────────────────────────────────────────
  if (!fs.existsSync(LOCAL_EXPORTS_DIR)) fs.mkdirSync(LOCAL_EXPORTS_DIR, { recursive: true });
  const localPath = path.join(LOCAL_EXPORTS_DIR, `offline_${dateStr}.xlsx`);
  await wb.xlsx.writeFile(localPath);
  _rotateDumps(LOCAL_EXPORTS_DIR);

  // Copia su Google Drive se in questo momento è raggiungibile.
  try {
    await _syncDumpsToDrive();
  } catch (err) {
    console.warn('[offline-dump] Copia su Drive non riuscita (verrà ritentata):', err.message);
  }
  const driveDir = _resolveDriveDir();
  const drivePath = driveDir ? path.join(driveDir, `offline_${dateStr}.xlsx`) : null;
  return drivePath && fs.existsSync(drivePath) ? drivePath : localPath;
}

// ── Job principale ────────────────────────────────────────────────────────────

async function _run() {
  const dateStr = _today();
  console.log(`[offline-dump] Avvio generazione offline_${dateStr}.xlsx ...`);
  try {
    const filePath = await _buildExcel(dateStr);
    console.log(`[offline-dump] File creato: ${filePath}`);
  } catch (err) {
    console.error(`[offline-dump] Errore generazione Excel:`, err);
  }
}

function scheduleOfflineDump() {
  const cronManager = require('../lib/cron-manager');
  // Ogni giorno alle 00:01 (ora italiana)
  cronManager.schedule('offline-dump', '1 0 * * *', 'Dump Offline (xlsx)', 'Export xlsx giornaliero (situazione + rose + liberi) alle 00:01', _run);
  // Ogni ora ritenta la copia su Google Drive dei dump rimasti in exports/
  cronManager.schedule('offline-dump-sync', '0 * * * *', 'Dump Offline — sync su Drive', 'Copia su Google Drive i dump locali non ancora sincronizzati', async () => {
    try {
      const r = await _syncDumpsToDrive();
      if (r.synced > 0) console.log(`[offline-dump] Sync su Drive: ${r.synced} file copiati`);
    } catch (err) {
      console.warn('[offline-dump] Sync su Drive fallita:', err.message);
    }
  });
  // Catch-up all'avvio (Drive potrebbe essere già disponibile)
  _syncDumpsToDrive().then(r => {
    if (r.synced > 0) console.log(`[offline-dump] Catch-up su Drive: ${r.synced} file copiati`);
  }).catch(err => console.warn('[offline-dump] Catch-up su Drive fallito:', err.message));
  console.log('[offline-dump] Job registrato (ogni giorno alle 00:01, Europe/Rome)');
}

module.exports = { scheduleOfflineDump, _run, _rotateDumps };
