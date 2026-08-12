// src/jobs/offline-dump.job.js
// Ogni giorno alle 00:01 (Europe/Rome) crea un file Excel offline_YYYYMMDD.xlsx
// nella cartella exports/ (radice progetto) con tre fogli:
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

const EXPORTS_DIR = 'G:\\Il mio Drive\\Danilo\\portale fantamanager\\xsls dump';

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
  if (!fs.existsSync(EXPORTS_DIR)) fs.mkdirSync(EXPORTS_DIR, { recursive: true });
  const filePath = path.join(EXPORTS_DIR, `offline_${dateStr}.xlsx`);
  await wb.xlsx.writeFile(filePath);
  return filePath;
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
  console.log('[offline-dump] Job registrato (ogni giorno alle 00:01, Europe/Rome)');
}

module.exports = { scheduleOfflineDump, _run };
