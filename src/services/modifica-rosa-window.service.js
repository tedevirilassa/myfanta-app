// src/services/modifica-rosa-window.service.js
// Finestra "Modifica Rosa" dopo la giornata X (default: 10ª) del campionato.
//
// Contesto: la pagina /fanta/modifica-rosa permette a ogni presidente di
// riordinare la propria rosa (InRosa / FuoriRosa / U21), ad esempio per
// spostare un giocatore da FuoriRosa o U21 in rosa. Questa finestra deve
// restare APERTA per un numero di giorni parametrizzato (default 7) a partire
// dal giorno DOPO che la giornata scelta (default 10ª) si è giocata, e poi
// chiudersi definitivamente (per quella stagione).
//
// Due modalità (parametri DB, tabella `parametri`):
//   - AUTO (default): la finestra si apre da sola leggendo il calendario
//     reale caricato dall'admin in `botteghino_calendario` (competizione
//     'Campionato', stagione corrente). Parametri:
//       rosa_mod_auto     '1'/'0'   abilita la modalità automatica (default '1')
//       rosa_mod_giornata numero     giornata dopo cui si apre (default 10)
//       rosa_mod_giorni   numero     giorni di durata della finestra (default 7)
//   - MANUALE (override): se `rosa_mod_inizio` E `rosa_mod_fine` sono valorizzate
//     la finestra usa quelle date (comportamento storico). L'override manuale ha
//     la precedenza sull'auto.
//
// Lock per presidente: quando un presidente salva le modifiche viene scritto il
// parametro `rosa_mod_salvata_<fantaTeamId>` con valore = `signature` della
// finestra corrente. Se la finestra cambia (nuova stagione / nuova giornata /
// nuove date manuali) la signature cambia e il lock precedente non vale più:
// ogni finestra nuova = nuova possibilità di modifica, senza intervento admin.
"use strict";

const prisma           = require("../lib/prisma");
const parametriService = require("./parametri.service");

const DEFAULT_GIORNATA = 10;
const DEFAULT_GIORNI   = 7;
const LOCK_PREFIX      = "rosa_mod_salvata_";

// ── Cache breve (la finestra dipende da parametri + calendario, che cambiano raramente) ──
let _cache     = null;
let _cacheAt   = 0;
const CACHE_TTL = 45 * 1000;

function _todayRomeKey() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome" }).format(new Date());
}

function _addDaysKey(key, days) {
  const [y, m, d] = String(key).split("-").map(Number);
  if (!y || !m || !d) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + Number(days || 0));
  return dt.toISOString().slice(0, 10);
}

/** "YYYY-MM-DD" → Date a mezzanotte locale. */
function _keyToDate(key) {
  if (!key) return null;
  const [y, m, d] = String(key).split("-").map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d);
}

function _fmtData(key) {
  if (!key) return "—";
  const [y, m, d] = String(key).split("-");
  if (!y || !m || !d) return key;
  return `${d}/${m}/${y}`;
}

/** Giorni interi rimasti fino alla fine (inclusa) della finestra (>=1 quando attiva). */
function _giorniRimasti(fineKey) {
  if (!fineKey) return null;
  const fine = _keyToDate(fineKey);
  if (!fine) return null;
  const fineEnd = fine.getTime() + 24 * 60 * 60 * 1000; // fine giornata
  const ms = fineEnd - Date.now();
  if (ms <= 0) return 0;
  return Math.ceil(ms / (24 * 60 * 60 * 1000));
}

function _stagioneCorrente(params) {
  const meseInizio = parseInt((params.stagione_inizio || "01-07").split("-")[1], 10) || 7;
  const now        = new Date();
  const annoInizio = now.getMonth() + 1 >= meseInizio ? now.getFullYear() : now.getFullYear() - 1;
  return `${annoInizio}-${annoInizio + 1}`;
}

function _numeroGiornata(params) {
  const n = parseInt(params.rosa_mod_giornata, 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_GIORNATA;
}

function _numeroGiorni(params) {
  const n = parseInt(params.rosa_mod_giorni, 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_GIORNI;
}

/**
 * Decide la modalità attiva.
 *  - Se il parametro `rosa_mod_auto` ESISTE: '1'/'true' → auto; '0' → manuale
 *    (se ci sono date) o off.
 *  - Se NON esiste ancora (DB non migrato): se sono valorizzate le date manuali
 *    usa la manuale (compatibilità), altrimenti auto (nuovo comportamento).
 */
function _modalita(params) {
  const hasAuto = Object.prototype.hasOwnProperty.call(params, "rosa_mod_auto");
  const autoVal = String(params.rosa_mod_auto ?? "").trim().toLowerCase();
  const autoOn  = autoVal === "1" || autoVal === "true";
  const hasManual = !!(params.rosa_mod_inizio && params.rosa_mod_fine);
  if (hasAuto) {
    if (autoOn) return "auto";
    return hasManual ? "manual" : "off";
  }
  return hasManual ? "manual" : "auto";
}

/** Estrae il numero da una etichetta giornata ("10a" → 10, "10°" → 10, "Quarti" → null). */
function _giornataNumero(etichetta) {
  const m = String(etichetta).match(/(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

function _baseWindow(extra) {
  return {
    mode:              "off",
    attiva:            false,
    motivo:            "non_configurata", // aperta | non_ancora | scaduta | no_calendario | non_configurata
    giornata:          null,
    giorni:            null,
    ultimaDataGiornata: null,
    inizioKey:         null,
    fineKey:           null,
    inizio:            null,
    fine:              null,
    prossimaAperturaKey: null,
    giorniRimasti:     null,
    scadenzaFormattata: "—",
    prossimaAperturaFormattata: "—",
    giornataGiocataFormattata: "—",
    signature:         null,
    ...extra,
  };
}

/**
 * Calcola la finestra corrente di modifica rosa.
 * La logica è pura (parametri + calendario) e viene cacheata per CACHE_TTL.
 */
async function _calcola() {
  const params   = await parametriService.getAll();
  const oggiKey  = _todayRomeKey();
  const stagione = _stagioneCorrente(params);
  const modalita = _modalita(params);

  // ── Modalità manuale (date esplicite; attiva solo se l'auto è disattivata) ──
  if (modalita === "manual") {
    const inizioRaw = String(params.rosa_mod_inizio || "").trim();
    const fineRaw   = String(params.rosa_mod_fine   || "").trim();
    const attiva  = oggiKey >= inizioRaw && oggiKey <= fineRaw;
    const scaduta = oggiKey > fineRaw;
    const fineKey = fineRaw;
    return _baseWindow({
      mode:     "manual",
      attiva,
      motivo:   attiva ? "aperta" : (scaduta ? "scaduta" : "non_ancora"),
      inizioKey: inizioRaw,
      fineKey,
      inizio:   _keyToDate(inizioRaw),
      fine:     _keyToDate(fineRaw),
      prossimaAperturaKey: scaduta ? null : inizioRaw,
      giorniRimasti: attiva ? _giorniRimasti(fineKey) : null,
      scadenzaFormattata: _fmtData(fineKey),
      prossimaAperturaFormattata: _fmtData(inizioRaw),
      signature: `manual:${inizioRaw}:${fineKey}`,
    });
  }

  // ── Modalità automatica dal calendario ──
  if (modalita === "auto") {
    const giornata = _numeroGiornata(params);
    const giorni   = _numeroGiorni(params);
    let dates = [];
    try {
      const rows = await prisma.botteghinoCalendario.findMany({
        where:   { stagione, competizione: "Campionato" },
        select:  { giornata: true, data: true },
      });
      dates = rows
        .filter((r) => _giornataNumero(r.giornata) === giornata)
        .map((r) => r.data)
        .filter(Boolean)
        .sort();
    } catch (err) {
      console.warn("[modifica-rosa-window] botteghino_calendario non leggibile:", err.message);
    }

    if (dates.length === 0) {
      return _baseWindow({
        mode:    "auto",
        attiva:  false,
        motivo:  "no_calendario",
        giornata,
        giorni,
        signature: `auto:${stagione}:g${giornata}`,
      });
    }

    // La giornata si considera giocata quando è passata l'ultima partita del turno.
    const ultimaData = dates[dates.length - 1];
    const inizioKey  = _addDaysKey(ultimaData, 1); // si apre il giorno dopo
    const fineKey    = _addDaysKey(ultimaData, giorni);
    const attiva     = oggiKey >= inizioKey && oggiKey <= fineKey;
    const scaduta    = oggiKey > fineKey;

    return _baseWindow({
      mode:               "auto",
      attiva,
      motivo:             attiva ? "aperta" : (scaduta ? "scaduta" : "non_ancora"),
      giornata,
      giorni,
      ultimaDataGiornata: ultimaData,
      inizioKey,
      fineKey,
      inizio:             _keyToDate(inizioKey),
      fine:               _keyToDate(fineKey),
      prossimaAperturaKey: scaduta ? null : (attiva ? null : inizioKey),
      giorniRimasti:      attiva ? _giorniRimasti(fineKey) : null,
      scadenzaFormattata: _fmtData(fineKey),
      prossimaAperturaFormattata: _fmtData(inizioKey),
      giornataGiocataFormattata:  _fmtData(ultimaData),
      signature: `auto:${stagione}:g${giornata}:${inizioKey}:${fineKey}`,
    });
  }

  // Modalità off: né manuale né auto abilitata
  return _baseWindow({ mode: "off", motivo: "non_configurata" });
}

/** Ritorna la finestra corrente (con cache breve). */
async function getFinestra() {
  const now = Date.now();
  if (_cache && now - _cacheAt < CACHE_TTL) return _cache;
  const win = await _calcola();
  _cache   = win;
  _cacheAt = now;
  return win;
}

function invalidateCache() {
  _cache   = null;
  _cacheAt = 0;
}

// ── Lock per presidente (una modifica per finestra) ──────────────────────────

function _lockKey(fantaTeamId) {
  return `${LOCK_PREFIX}${fantaTeamId}`;
}

/**
 * True se il presidente ha GIÀ salvato la rosa nella finestra corrente.
 * Il lock vale solo se la finestra è attiva e il valore salvato corrisponde
 * alla `signature` corrente (finestre diverse → lock scaduto automaticamente).
 */
async function isLocked(fantaTeamId, win) {
  if (!fantaTeamId) return false;
  if (!win || !win.attiva) return false;
  const riga = await prisma.parametro.findUnique({
    where:  { chiave: _lockKey(fantaTeamId) },
    select: { valore: true },
  });
  return !!riga && riga.valore === win.signature;
}

/** Registra il lock per il presidente nella finestra corrente. */
async function setLocked(fantaTeamId, win) {
  if (!fantaTeamId || !win || !win.attiva) return;
  await prisma.parametro.upsert({
    where:  { chiave: _lockKey(fantaTeamId) },
    update: { valore: win.signature },
    create: {
      chiave:      _lockKey(fantaTeamId),
      valore:      win.signature,
      descrizione: `Lock modifica rosa team ${fantaTeamId} (finestra ${win.signature})`,
    },
  });
}

/** Azzera i lock di tutti i presidenti (nuova finestra / riconfigurazione admin). */
async function resetAllLocks() {
  await prisma.parametro.deleteMany({ where: { chiave: { startsWith: LOCK_PREFIX } } });
}

/** Conta quanti presidenti hanno già salvato nella finestra corrente. */
async function countSalvati(win) {
  if (!win || !win.attiva) return 0;
  const rows = await prisma.parametro.findMany({
    where:  { chiave: { startsWith: LOCK_PREFIX } },
    select: { valore: true },
  });
  return rows.filter((r) => r.valore === win.signature).length;
}

module.exports = {
  DEFAULT_GIORNATA,
  DEFAULT_GIORNI,
  getFinestra,
  invalidateCache,
  isLocked,
  setLocked,
  resetAllLocks,
  countSalvati,
  _todayRomeKey,
};
