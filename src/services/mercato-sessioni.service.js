'use strict';

// src/services/mercato-sessioni.service.js
// Sessioni di mercato "standard" (Art. 20 del regolamento) e decorrenza degli
// acquisti fatti a mercato CHIUSO.
//
// Regola (Art. 20): il mercato è sempre aperto, ma gli acquisti fatti durante le
// sessioni standard entrano subito in rosa; gli altri "saranno perfezionati e
// integrati all'apertura del mercato standard" → acquisto DIFFERITO:
//   - il PREZZO si paga subito (all'aggiudicazione);
//   - contratto, stipendio e inserimento in rosa avvengono alla decorrenza
//     (all'apertura), con lo stipendio ricalcolato sul valore aggiornato.
//
// Le finestre sono i parametri DB `mercato_estivo_*` (default 01/07 → 15/09) e
// `mercato_invernale_*` (default 01/01 → 15/02).

const cadence = require('./sync-tm-cadence.service');

const MS_GIORNO = 24 * 60 * 60 * 1000;

/** Chiave YYYY-MM-DD nel fuso Europe/Rome. */
function chiaveRome(data = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date(data));
}

function _ggmm(valore, def) {
  const [g, m] = String(valore || def).split('-').map(Number);
  if (!g || !m) { const [g2, m2] = String(def).split('-').map(Number); return { g: g2, m: m2 }; }
  return { g, m };
}

/** Stato delle finestre standard per una data. */
function finestreStandard(params, data = new Date()) {
  return cadence.finestreMercato(params, data);
}

/**
 * Data di decorrenza di un acquisto fatto alla data indicata.
 * @returns {{ differita: boolean, decorrenza: Date|null, etichetta: string, finestre: object }}
 *   decorrenza = data di apertura della prossima sessione standard (null se già aperto).
 */
function decorrenzaAcquisto(params, data = new Date()) {
  const finestre = finestreStandard(params, data);
  if (finestre.aperta) {
    return { differita: false, decorrenza: null, etichetta: finestre.etichetta, finestre };
  }

  const oggi = new Date(data);
  const anno  = Number(chiaveRome(oggi).slice(0, 4));
  const est   = _ggmm(params.mercato_estivo_inizio,    '01-07');
  const inv   = _ggmm(params.mercato_invernale_inizio, '01-01');

  // Candidati: aperture delle due sessioni per anno-1, anno, anno+1
  const cand = [];
  for (const a of [anno - 1, anno, anno + 1]) {
    cand.push(new Date(Date.UTC(a, est.m - 1, est.g)));
    cand.push(new Date(Date.UTC(a, inv.m - 1, inv.g)));
  }
  const prossima = cand
    .filter(d => d.getTime() > oggi.getTime())
    .sort((a, b) => a - b)[0] || null;

  const etichetta = prossima
    ? new Intl.DateTimeFormat('it-IT', { timeZone: 'Europe/Rome', day: '2-digit', month: '2-digit', year: 'numeric' }).format(prossima)
    : '—';

  return {
    differita:  !!prossima,
    decorrenza: prossima,
    etichetta,
    finestre,
  };
}

/** "MM-YYYY" (formato dataStipula) da una data. */
function meseAnno(data) {
  const d = new Date(data);
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${d.getUTCFullYear()}`;
}

/**
 * "MM-YYYY" della data nel fuso Europe/Rome.
 * Serve per le decorrenze: `differitaAl` è mezzanotte italiana del 01/01, che in
 * UTC è il 31/12 alle 23:00 — `meseAnno()` la leggerebbe come dicembre.
 */
function meseAnnoRome(data) {
  const chiave = chiaveRome(data); // YYYY-MM-DD
  return `${chiave.slice(5, 7)}-${chiave.slice(0, 4)}`;
}

/** true se la decorrenza cade nella sessione estiva (per la % stipendio). */
function isDecorrenzaEstiva(params, data) {
  const mese = Number(chiaveRome(data).split('-')[1]);
  const est  = _ggmm(params.mercato_estivo_inizio, '01-07');
  return mese === est.m;
}

module.exports = { chiaveRome, finestreStandard, decorrenzaAcquisto, meseAnno, meseAnnoRome, isDecorrenzaEstiva, MS_GIORNO };
