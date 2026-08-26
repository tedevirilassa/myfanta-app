// src/data/calendario-botteghino.js
// Parser e helper per il calendario del "botteghino": ogni giornata i team che
// giocano IN CASA incassano i crediti del botteghino (importo configurabile, job
// in src/jobs/cron-botteghino.job.js).
//
// Il calendario ATTIVO vive nel DB (tabella `botteghino_calendario`) e viene
// caricato dall'admin (pagina Parametri → Botteghino) da un file CSV. Questo
// modulo fornisce:
//   - parseCsv(text):  trasforma il contenuto di un CSV nel formato atteso in
//                      righe normalizzate (gestisce il formato Fantamaster)
//   - buildTeamLookup/_norm/_normAlias: risolvono i nomi squadre CSV → fanta_teams
//
// Il file affiancato `calendario-botteghino.csv` è la copia di riferimento
// dell'ultimo campionato caricato (CALENDARIO serve solo per seed/referenza).
//
// Formato CSV atteso (delimitatore `;`; si possono usare sia campi semplici sia
// il formato con riga e campi quotati con doppie virgolette):
//   giornata;casa;ospite;data_fine;competizione
//   1a;Flamingol;BOrdello e PEcorina;24 agosto 2026;Campionato
//
//   "giornata;""casa"";""ospite"";""data_fine"";""competizione"""
//   "1a;""Flamingol"";""BOrdello e PEcorina"";""24 agosto 2026"";""Campionato"""
//
// `data_fine` è il giorno in cui si gioca: accetta "24 agosto 2026" (italiano),
// "2026-08-24" (ISO) oppure "24/08/2026". La colonna `competizione` è opzionale
// (default "Campionato"): su una stessa data possono esserci più partite di più
// competizioni (es. campionato + coppe), ognuna accredita il botteghino ai team in casa.

'use strict';

const fs   = require('fs');
const path = require('path');

const CSV_PATH = path.join(__dirname, 'calendario-botteghino.csv');
const RAW      = fs.readFileSync(CSV_PATH, 'utf8');

const MESI = {
  gennaio: 1, febbraio: 2, marzo: 3, aprile: 4, maggio: 5, giugno: 6,
  luglio: 7, agosto: 8, settembre: 9, ottobre: 10, novembre: 11, dicembre: 12,
};

const _pad = (n) => String(n).padStart(2, '0');

/**
 * Parsa una riga di CSV (semplice o quotata con doppie virgolette).
 * Ritorna l'array dei campi oppure null se vuota.
 */
function _parseLine(line) {
  let s = line.trim();
  if (!s) return null;
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1); // BOM
  if (s.startsWith('"')) s = s.slice(1);
  if (s.endsWith('"')) s = s.slice(0, -1);
  s = s.replace(/""/g, '"');
  return s.split(';').map((f) => f.trim().replace(/^"|"$/g, ''));
}

/**
 * "24 agosto 2026" → "2026-08-24". Accetta anche "2026-08-24" e "24/08/2026".
 * Ritorna null se non parsabile.
 */
function _parseData(dataFine) {
  const raw = String(dataFine).trim();
  if (!raw) return null;

  // ISO "2026-08-24"
  let m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;

  // Italiano "24 agosto 2026"
  m = raw.match(/^(\d{1,2})\s+([a-zàèéìòù]+)\s+(\d{4})$/i);
  if (m) {
    const mm = MESI[m[2].toLowerCase()];
    if (mm) return `${m[3]}-${_pad(mm)}-${_pad(Number(m[1]))}`;
  }

  // "24/08/2026" (gg/mm/aaaa)
  m = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[3]}-${_pad(Number(m[2]))}-${_pad(Number(m[1]))}`;

  return null;
}

/**
 * Trasforma il contenuto di un CSV nel formato atteso in righe normalizzate.
 * Salta l'eventuale riga di intestazione e le righe malformate.
 *
 * @param {string} text - contenuto del file CSV
 * @param {object} [opts]
 * @param {string} [opts.competizioneDefault="Campionato"] - usato se la colonna competizione manca
 * @returns {Array<{giornata:string, casa:string, ospite:string, data:string, competizione:string, dataRaw:string}>}
 */
function parseCsv(text, opts = {}) {
  const competizioneDefault = opts.competizioneDefault || 'Campionato';
  const righe = [];

  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const fields = _parseLine(line);
    if (!fields || fields.length < 4) continue;

    // Skip header (riga che contiene "giornata")
    if (fields[0].toLowerCase().includes('giornata')) continue;

    const [giornata, casa, ospite, dataFine, competizione] = fields;
    const data = _parseData(dataFine);
    if (!data) continue;

    righe.push({
      giornata:    giornata.trim(),
      casa:        casa.trim(),
      ospite:      ospite.trim(),
      data,
      dataRaw:     dataFine.trim(),
      competizione: (competizione && competizione.trim()) || competizioneDefault,
    });
  }
  return righe;
}

/**
 * Calendario di riferimento (copia dell'ultimo CSV caricato in repo).
 * Array di { giornata, casa, ospite, data, competizione }.
 */
const CALENDARIO = parseCsv(RAW);

/**
 * Partite del calendario di riferimento in una certa data.
 * @param {string} isoDate - "YYYY-MM-DD"
 */
function getPartitePerData(isoDate) {
  return CALENDARIO.filter((m) => m.data === isoDate);
}

/**
 * Tutte le date del calendario di riferimento, ordinate.
 * @returns {string[]} - array di "YYYY-MM-DD"
 */
function getDateGiocate() {
  return [...new Set(CALENDARIO.map((m) => m.data))].sort();
}

/**
 * Normalizza un nome squadra per il match case-insensitive:
 * minuscole, senza accenti, spazi singoli, rimozione suffissi (fc/cf/ss/as).
 * Es. "Lulic 71 FC" → "lulic 71" · "La Banda del Gobbo" → "la banda del gobbo".
 */
function _norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(fc|cf|ss|as)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Refusi/varianti noti CSV → nome DB quando la normalizzazione non basta.
// Es. il sito esterno scrive "Metereofagia Fc" / "Meteorofagia FC" / "lulic71"
// / "ragionier ugo caprozzi", il DB "Meteorafagia FC" / "Lulic 71" / "Ragionierugocaprozzi".
const ALIAS = {
  'metereofagia':          'meteorafagia',           // CSV campionato
  'meteorofagia':          'meteorafagia',           // CSV coppa ("Meteorofagia FC")
  'lulic71':               'lulic 71',               // CSV coppa
  'ragionier ugo caprozzi':'ragionierugocaprozzi',   // CSV coppa
};

/**
 * Normalizza applicando anche l'eventuale alias.
 */
function _normAlias(s) {
  const n = _norm(s);
  return ALIAS[n] || n;
}

/**
 * Costruisce una lookup Map: chiave = nome normalizzato (con alias) → oggetto
 * team completo (id, nome, user, ecc.). I team passati devono essere le righe
 * di `fanta_teams` (almeno id e nome).
 *
 * @param {Array<object>} teams
 * @returns {Map<string, object>}
 */
function buildTeamLookup(teams) {
  const map = new Map();
  for (const t of teams) {
    const key = _normAlias(t.nome);
    if (!map.has(key)) map.set(key, t);
  }
  return map;
}

module.exports = {
  CALENDARIO,
  parseCsv,
  getPartitePerData,
  getDateGiocate,
  buildTeamLookup,
  _norm,
  _normAlias,
};
