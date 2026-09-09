'use strict';

// src/services/sync-quotazioni.service.js
// Orchestrazione scraping Transfermarkt + upsert DB

const prisma = require('../lib/prisma');
const {
  scrapeSquadFromBrowser,
  createBrowser,
  withRetry,
  SERIE_A_TEAMS,
} = require('./transfermarkt.service');
const parametriService = require('./parametri.service');
const { logAction }    = require('./log.service');

const BROWSER_RESTART_EVERY = 5; // nuova istanza browser ogni N squadre
const PARAM_STATUS          = 'sync_tm_status';

function getStagioneCorrente(params) {
  const stagioneInizio = params.stagione_inizio || '01-07';
  const meseInizio = parseInt(stagioneInizio.split('-')[1], 10) || 7;
  const oggi = new Date();
  const meseOggi = oggi.getMonth() + 1;
  const anno = meseOggi >= meseInizio ? oggi.getFullYear() : oggi.getFullYear() - 1;
  return `${anno}-${anno + 1}`;
}

// ── Normalizzazione nome per matching ────────────────────────────────────────

const EXTRA_NORM = {"\u00d8":"O","\u00f8":"o","\u0141":"L","\u0142":"l","\u0110":"D","\u0111":"d","\u00c6":"AE","\u00e6":"ae","\u0152":"OE","\u0153":"oe","\u0131":"i","\u0130":"I","\u00df":"ss","\u00de":"Th","\u00fe":"th"};
function normalizeName(str) {
  if (!str) return '';
  let out = str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  out = out.replace(/[\u00d8\u00f8\u0141\u0142\u0110\u0111\u00c6\u00e6\u0152\u0153\u0131\u0130\u00df\u00de\u00fe]/g, (ch) => EXTRA_NORM[ch] || ch);
  return out.toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// ── Stato live nel parametro DB (G1) ────────────────────────────────────────

async function _upsertStatus(obj) {
  try {
    const valore = JSON.stringify({ ...obj, updatedAt: new Date().toISOString() });
    await prisma.parametro.upsert({
      where:  { chiave: PARAM_STATUS },
      update: { valore },
      create: { chiave: PARAM_STATUS, valore, descrizione: 'Stato live sync TM automatico' },
    });
    parametriService.invalidateCache();
  } catch { /* non bloccante */ }
}

async function _clearStatus() {
  try {
    await prisma.parametro.deleteMany({ where: { chiave: PARAM_STATUS } });
    parametriService.invalidateCache();
  } catch { /* non bloccante */ }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

// Converte "YYYY-MM-DD" in Date per Prisma (campo DateTime). Ritorna null se non valida.
function toDate(s) {
  if (!s) return null;
  if (s instanceof Date) return isNaN(s.getTime()) ? null : s;
  const d = new Date(`${s}T00:00:00.000Z`);
  return isNaN(d.getTime()) ? null : d;
}

// ── Elaborazione giocatori per squadra ──────────────────────────────────────

/**
 * Persiste i giocatori scrapati di una squadra nel DB.
 * Usa Map in-memory precaricate (C1) e batch writes in transaction (C2).
 * Usa transfermarktId come chiave primaria di match, nome come fallback (F1).
 *
 * @returns {Set<number>} IDs trovati in questa squadra
 */
let _idTesseratiCache = null;
async function _getIdTesserati() {
  if (!_idTesseratiCache) {
    const rows = await prisma.contratto.findMany({
      where:  { valido: true },
      select: { giocatoreId: true },
    });
    _idTesseratiCache = new Set(rows.map(c => c.giocatoreId));
  }
  return _idTesseratiCache;
}

async function _processTeamPlayers({
  teamNome, giocatori, playerByTmId, playerByNome,
  skipUnchanged, adminId, onEvent, stats, rientratiById,
}) {
  const idScrapati = new Set();
  const toUpdate   = [];
  const toCreate   = [];
  const logEntries = [];
  // Giocatori di questa squadra che da inattivi tornano attivi (rientro in Serie A):
  // vengono registrati SOLO dopo che la scrittura in DB è andata a buon fine.
  const rientratiTeam = [];
  // Tesserati (contratto valido attivo) → ruolo congelato: 1 sola query per sync
  const idTesserati = await _getIdTesserati();

  for (const g of giocatori) {
    try {
      // F1: match per transfermarktId → fallback per nome normalizzato
      let existing = g.transfermarktId ? playerByTmId.get(g.transfermarktId) : null;
      if (!existing) existing = playerByNome.get(normalizeName(g.nome)) || null;

      if (existing) {
        // Rientro in Serie A: era inattivo nel DB e ora è in una rosa di Serie A
        if (!existing.active) {
          rientratiTeam.push({ id: existing.id, nome: existing.nome, squadra: g.squadra });
        }

        const addTmId = g.transfermarktId && !existing.transfermarktId
          ? { transfermarktId: g.transfermarktId }
          : {};
        // Ruolo congelato per i TESSERATI: se il giocatore ha un contratto
        // valido attivo, lo scraping non tocca ruolo/ruoloEsteso (i presidenti
        // contano su ruoli/slot stabili in stagione). I liberi seguono TM.
        const ruoloLibero = !idTesserati.has(existing.id);
        const updateData = {
          squadra: g.squadra,
          valore:  g.valore,
          active:  true,
          ...(ruoloLibero && g.ruoloEsteso && { ruoloEsteso: g.ruoloEsteso }),
          ...(ruoloLibero && g.ruolo       && { ruolo:       g.ruolo }),
          ...(toDate(g.dataNascita) && { dataNascita: toDate(g.dataNascita) }),
          ...(g.eta != null  && { eta:         g.eta }),
          ...addTmId,
        };

        // C1: confronto con dati cached — nessuna query extra al DB
        const vDb = existing.valore != null ? Math.round(Number(existing.valore) * 100) : null;
        const vTm = g.valore        != null ? Math.round(Number(g.valore)        * 100) : null;
        const dnDb = existing.dataNascita ? new Date(existing.dataNascita).toISOString().slice(0, 10) : null;
        const dnTm = g.dataNascita ? String(g.dataNascita).slice(0, 10) : null;

        // dataCambiata = criteri reportistica: dati tecnici del giocatore variati
        // (per i tesserati i ruoli non contano: restano quelli attuali)
        const dataCambiata =
          vDb !== vTm ||
          (ruoloLibero && g.ruolo       && existing.ruolo      !== g.ruolo) ||
          (ruoloLibero && g.ruoloEsteso && existing.ruoloEsteso !== g.ruoloEsteso) ||
          (g.eta != null && existing.eta        !== g.eta) ||
          (dnTm          && dnDb               !== dnTm);

        let changed = true;
        if (skipUnchanged) {
          changed = !existing.active ||
            existing.squadra !== g.squadra ||
            dataCambiata ||
            !!addTmId.transfermarktId;
        }

        if (changed) {
          toUpdate.push({ id: existing.id, updateData, valore: g.valore });
          logEntries.push({ type: 'update', id: existing.id, updateData });
          stats.realChanges++;
        }

        // Aggiorna la cache in-memory dopo ogni match
        existing.squadra = g.squadra;
        existing.valore  = g.valore;
        existing.active  = true;
        if (ruoloLibero && g.ruolo)       existing.ruolo       = g.ruolo;
        if (ruoloLibero && g.ruoloEsteso) existing.ruoloEsteso = g.ruoloEsteso;
        if (g.eta != null)                existing.eta         = g.eta;
        if (dnTm)                         existing.dataNascita = toDate(g.dataNascita);
        if (addTmId.transfermarktId) {
          existing.transfermarktId = g.transfermarktId;
          playerByTmId.set(g.transfermarktId, existing);
        }

        idScrapati.add(existing.id);
        if (dataCambiata) stats.aggiornati++;
        else              stats.invariati++;
      } else {
        toCreate.push(g);
      }
    } catch (err) {
      stats.erroriRiga++;
      onEvent({ type: 'warn', msg: `  ✗ "${g.nome}" (${teamNome}): ${err.message}` });
    }
  }

  // C2: batch writes in una singola transaction per squadra
  const createdPlayers = [];
  if (toUpdate.length > 0 || toCreate.length > 0) {
    await prisma.$transaction(async (tx) => {
      for (const { id, updateData, valore } of toUpdate) {
        await tx.giocatore.update({ where: { id }, data: updateData });
        await tx.quotazione.create({ data: { giocatoreId: id, valore, fonte: 'transfermarkt' } });
      }
      for (const g of toCreate) {
        const nuovo = await tx.giocatore.create({
          data: {
            nome:            g.nome,
            ruolo:           g.ruolo      || 'C',
            ruoloEsteso:     g.ruoloEsteso || null,
            squadra:         g.squadra,
            valore:          g.valore,
            dataNascita:     toDate(g.dataNascita),
            eta:             g.eta         ?? null,
            transfermarktId: g.transfermarktId || null,
            active:          true,
          },
        });
        await tx.quotazione.create({ data: { giocatoreId: nuovo.id, valore: g.valore, fonte: 'transfermarkt' } });
        createdPlayers.push({ g, id: nuovo.id });
      }
    });
  }

  // Registra i rientrati (inattivi → attivi) solo a scrittura riuscita
  for (const r of rientratiTeam) {
    if (!rientratiById.has(r.id)) rientratiById.set(r.id, r);
  }

  // Post-transaction: aggiorna cache e stats per i giocatori creati
  for (const { g, id } of createdPlayers) {
    const entry = {
      id, nome: g.nome, squadra: g.squadra, valore: g.valore, active: true,
      ruolo: g.ruolo || 'C', ruoloEsteso: g.ruoloEsteso || null,
      transfermarktId: g.transfermarktId || null,
    };
    playerByNome.set(normalizeName(g.nome), entry);
    if (g.transfermarktId) playerByTmId.set(g.transfermarktId, entry);
    idScrapati.add(id);
    logEntries.push({ type: 'create', id, nome: g.nome, ruolo: g.ruolo, squadra: g.squadra, valore: g.valore });
    stats.nuovi++;
    stats.realChanges++;
  }

  if (adminId) {
    for (const e of logEntries) {
      if (e.type === 'update') {
        await logAction({ azione: 'UPDATE', entita: 'giocatore', entitaId: e.id, dettaglio: { dopo: e.updateData }, adminId });
      } else {
        await logAction({ azione: 'CREATE', entita: 'giocatore', entitaId: e.id, dettaglio: { dopo: { nome: e.nome, ruolo: e.ruolo, squadra: e.squadra, valore: e.valore } }, adminId });
      }
    }
  }

  return idScrapati;
}

// ── Sync principale ──────────────────────────────────────────────────────────

/**
 * Esegue il ciclo completo: scraping → upsert giocatori → storico quotazioni
 * → marcatura inattivi (deferred).
 *
 * Ottimizzazioni:
 *   A1 – Checkpoint per-team: resume automatico dopo interruzione
 *   B1 – Inattivazione deferred: marcatura active=false solo a fine sync completo
 *   C1 – 1 sola query DB per caricare tutti i giocatori + lookup O(1) in-memory
 *   C2 – Batch writes per squadra in $transaction
 *   D1 – Restart browser ogni BROWSER_RESTART_EVERY squadre
 *   D2 – Rilevamento crash browser + relaunch nel retry
 *   E1 – Retry intra-job per squadre fallite (browser fresco + delay maggiore)
 *   F1 – Match per transfermarktId (priorità) con fallback per nome normalizzato
 *   G1 – Stato live nel parametro sync_tm_status (consultabile dalla UI)
 *
 * @param {Function} onEvent          callback SSE { type, msg }
 * @param {string|null} squadraFiltro solo questa squadra (disabilita checkpoint/retry)
 * @param {number|null} adminId
 * @param {{ skipUnchanged?: boolean }} opts
 * @returns {Promise<object>} statistiche finali
 */
async function syncQuotazioni(onEvent = console.log, squadraFiltro = null, adminId = null, opts = {}) {
  const { skipUnchanged = false } = opts;
  _idTesseratiCache = null; // ricalcola i tesserati (ruoli congelati) a ogni sync
  const useCheckpoint = !squadraFiltro; // checkpoint solo per sync completo

  const stats = {
    squadreOk:      0,
    squadreKo:      0,
    aggiornati:     0, // dati tecnici cambiati (valore/ruolo/eta/dataNascita)
    invariati:      0, // trovati nel DB ma nessun dato tecnico cambiato
    nuovi:          0,
    inattivi:       0,
    erroriRiga:     0,
    realChanges:    0,
    squadreSkipped: 0,
  };

  const label = squadraFiltro ? squadraFiltro : 'tutte le squadre';
  onEvent({ type: 'info', msg: `🚀 Avvio scraping Transfermarkt (${label})…` });

  // Carica configurazione
  const teamNames   = squadraFiltro ? [squadraFiltro] : await parametriService.getSerieATeamNames();
  const catalogo    = await parametriService.getSerieACatalogo();
  const ruoliMap    = await parametriService.getRuoliTM();
  const fullCatalog = catalogo || SERIE_A_TEAMS;
  const lista       = teamNames
    ? fullCatalog.filter(t => teamNames.includes(t.nome))
    : fullCatalog;

  // A1: Checkpoint — squadre già elaborate oggi (solo per sync completo)
  const giaScrapeOggi = useCheckpoint ? await parametriService.getSquadreScrapeOggi() : [];
  const checkpointSet = new Set(giaScrapeOggi);
  if (checkpointSet.size > 0) {
    onEvent({ type: 'info', msg: `📍 Checkpoint: ${checkpointSet.size} squadra/e già elaborate oggi, riprendo da dove mi ero fermato…` });
  }

  // C1: Precarica TUTTI i giocatori in memoria (1 sola query per l'intero sync)
  onEvent({ type: 'log', msg: '📦 Caricamento giocatori dal DB…' });
  const allPlayers   = await prisma.giocatore.findMany({
    select: { id: true, nome: true, squadra: true, valore: true, active: true, ruolo: true, ruoloEsteso: true, transfermarktId: true, eta: true, dataNascita: true },
  });
  const playerByNome = new Map(allPlayers.map(p => [normalizeName(p.nome), p]));
  const playerByTmId = new Map(
    allPlayers.filter(p => p.transfermarktId).map(p => [p.transfermarktId, p])
  );

  // B1: Set globale per inattivazione deferred
  const allIdScrapati = new Set(); // tutti gli ID trovati in qualsiasi squadra (questo run)
  const squadreOkSet  = new Set(); // squadre elaborate con successo
  const squadreKoList = [];        // {nome, slug} delle squadre fallite
  // Rientrati: giocatori inattivi ritrovati in Serie A (inattivi → attivi) in questo run
  const rientratiById = new Map(); // id → { id, nome, squadra }

  let teamsProcessed = checkpointSet.size;
  const totalTeams   = lista.length;

  // G1: Stato iniziale nel DB
  await _upsertStatus({ status: 'running', startedAt: new Date().toISOString(), done: teamsProcessed, total: totalTeams, currentTeam: null, squadreKo: 0 });

  // D1: Browser iniziale
  let browser = await createBrowser();
  let teamIdx = 0;
  onEvent({ type: 'log', msg: '[TM] Browser stealth avviato.' });

  // D2: Scraping con rilevamento crash browser nel retry
  const _scrape = (team) => withRetry(
    async () => {
      if (!browser.isConnected()) {
        onEvent({ type: 'log', msg: '[TM] Browser disconnesso, rilancio…' });
        try { await browser.close(); } catch { /* ignore */ }
        browser = await createBrowser();
      }
      return scrapeSquadFromBrowser(browser, team, (msg) => onEvent({ type: 'log', msg }), ruoliMap);
    },
    team.nome,
    (msg) => onEvent({ type: 'log', msg }),
  );

  try {
    // ── Primo passaggio ────────────────────────────────────────────────────
    for (const team of lista) {
      // A1: Salta squadre già nel checkpoint
      if (checkpointSet.has(team.nome)) {
        onEvent({ type: 'log', msg: `⏭ ${team.nome}: già elaborata oggi (checkpoint), salto.` });
        stats.squadreSkipped++;
        continue;
      }

      teamIdx++;

      // D1: Restart browser ogni BROWSER_RESTART_EVERY squadre nuove
      if (teamIdx > 1 && (teamIdx - 1) % BROWSER_RESTART_EVERY === 0) {
        onEvent({ type: 'log', msg: `[TM] Restart browser preventivo (ogni ${BROWSER_RESTART_EVERY} squadre)…` });
        try { await browser.close(); } catch { /* ignore */ }
        browser = await createBrowser();
      }

      // G1: Aggiorna stato live
      await _upsertStatus({
        status: 'running', startedAt: new Date().toISOString(),
        done: teamsProcessed, total: totalTeams,
        currentTeam: team.nome, squadreKo: squadreKoList.length,
      });

      onEvent({ type: 'log', msg: `[TM] Scraping ${team.nome}…` });
      const players = await _scrape(team);

      if (players === null) {
        stats.squadreKo++;
        squadreKoList.push(team);
        onEvent({ type: 'warn', msg: `⚠ Squadra ${team.nome} saltata (errore scraping)` });
        continue;
      }

      onEvent({ type: 'info', msg: `📋 Elaborazione ${team.nome} (${players.length} giocatori)…` });

      try {
        const idScrapati = await _processTeamPlayers({
          teamNome: team.nome, giocatori: players, playerByTmId, playerByNome,
          skipUnchanged, adminId, onEvent, stats, rientratiById,
        });
        idScrapati.forEach(id => allIdScrapati.add(id));
        squadreOkSet.add(team.nome);
        stats.squadreOk++;
        teamsProcessed++;

        // A1: Salva checkpoint dopo ogni squadra OK
        await parametriService.markSquadraScrapataOggi(team.nome);
        checkpointSet.add(team.nome);

        onEvent({ type: 'success', msg: `✅ ${team.nome}: ${players.length} giocatori elaborati` });
      } catch (err) {
        stats.squadreKo++;
        squadreKoList.push(team);
        onEvent({ type: 'warn', msg: `⚠ ${team.nome}: errore scrittura DB: ${err.message}` });
      }

      // Delay anti-bot
      await new Promise(r => setTimeout(r, 2000 + Math.floor(Math.random() * 2000)));
    }

    // E1: Retry intra-job per squadre KO (browser fresco + delay maggiore)
    if (squadreKoList.length > 0 && !squadraFiltro) {
      onEvent({ type: 'info', msg: `🔁 Retry ${squadreKoList.length} squadra/e fallita/e con browser fresco…` });
      try { await browser.close(); } catch { /* ignore */ }
      browser = await createBrowser();

      for (const team of squadreKoList) {
        if (checkpointSet.has(team.nome)) continue; // già recuperata

        onEvent({ type: 'log', msg: `[TM] Retry ${team.nome}…` });
        await new Promise(r => setTimeout(r, 10_000 + Math.floor(Math.random() * 5000)));

        const players = await withRetry(
          () => scrapeSquadFromBrowser(browser, team, (msg) => onEvent({ type: 'log', msg }), ruoliMap),
          `${team.nome} (retry)`,
          (msg) => onEvent({ type: 'log', msg }),
        );

        if (players === null) {
          onEvent({ type: 'warn', msg: `⚠ ${team.nome}: retry definitivamente fallito.` });
          continue;
        }

        try {
          const idScrapati = await _processTeamPlayers({
            teamNome: team.nome, giocatori: players, playerByTmId, playerByNome,
            skipUnchanged, adminId, onEvent, stats, rientratiById,
          });
          idScrapati.forEach(id => allIdScrapati.add(id));
          squadreOkSet.add(team.nome);
          stats.squadreOk++;
          stats.squadreKo = Math.max(0, stats.squadreKo - 1);
          teamsProcessed++;
          await parametriService.markSquadraScrapataOggi(team.nome);
          checkpointSet.add(team.nome);
          onEvent({ type: 'success', msg: `✅ ${team.nome}: recuperata al retry` });
        } catch (err) {
          onEvent({ type: 'warn', msg: `⚠ ${team.nome}: retry scrittura DB fallita: ${err.message}` });
        }
      }
    }

  } finally {
    try { await browser.close(); } catch { /* ignore */ }
    onEvent({ type: 'log', msg: '[TM] Browser chiuso.' });
  }

  // B1: Inattivazione deferred — solo dopo che TUTTE le squadre sono state elaborate.
  // Usa allIdScrapati globale per gestire correttamente i trasferimenti mid-session
  // (un giocatore trovato in qualsiasi squadra NON viene inattivato).
  if (squadreOkSet.size > 0) {
    const daInattivare = allPlayers.filter(p =>
      p.active && !allIdScrapati.has(p.id) && squadreOkSet.has(p.squadra)
    );

    if (daInattivare.length > 0) {
      await prisma.giocatore.updateMany({
        where: { id: { in: daInattivare.map(p => p.id) } },
        data:  { active: false },
      });

      if (adminId) {
        for (const p of daInattivare) {
          await logAction({ azione: 'UPDATE', entita: 'giocatore', entitaId: p.id, dettaglio: { prima: { active: true }, dopo: { active: false } }, adminId });
        }
      }

      const byTeam = new Map();
      for (const p of daInattivare) {
        if (!byTeam.has(p.squadra)) byTeam.set(p.squadra, []);
        byTeam.get(p.squadra).push(p.nome);
      }
      for (const [teamNome, nomi] of byTeam) {
        stats.inattivi    += nomi.length;
        stats.realChanges += nomi.length;
        onEvent({ type: 'warn', msg: `  ↓ ${teamNome}: ${nomi.length} inattivati (${nomi.join(', ')})` });
      }
    }
  }

  // G1: Cancella stato live
  await _clearStatus();

  // Espone i rientrati rilevati (il chiamante può scatenare la logica prelazioni)
  stats.rientrati = Array.from(rientratiById.values());

  return stats;
}

module.exports = { syncQuotazioni };
