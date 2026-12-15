// src/services/proposta-mosse.service.js
// Mosse di rosa dichiarate dal presidente alla conferma di un acquisto a
// MERCATO CHIUSO (proposta differita): vengono eseguite alla decorrenza,
// nella stessa transazione dell'ingresso del giocatore acquistato.
//
//   tipo 'SVINCOLO'    → svincolo di un giocatore INATTIVO (fuori Serie A):
//                        rimborso = ultimo valore TM + quota stipendio
//                        (100% sessione estiva / 50% invernale).
//   tipo 'SPOSTAMENTO' → spostamento interno InRosa/FuoriRosa → U21, per
//                        liberare lo slot della categoria in cui entra
//                        l'acquisto (U21: solo giocatori con età ≤ 21).
//
// La validazione avviene sullo STATO FINALE della rosa (stessa regola degli
// scambi P2P, vedi `rosa-slots.service`): svincolo + spostamento simultanei
// non devono mai passare da uno stato intermedio fuori limite.

'use strict';

const rosaSlots = require('./rosa-slots.service');

const TIPI = Object.freeze({ SVINCOLO: 'SVINCOLO', SPOSTAMENTO: 'SPOSTAMENTO' });

/** Normalizza un campo form (stringa o array) in lista di interi unici. */
function idsFromBody(raw) {
  const arr = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return [...new Set(arr.map((x) => parseInt(x, 10)).filter((n) => Number.isFinite(n)))];
}

function _nome(r) {
  return r?.nome || `#${r?.giocatoreId ?? r?.id ?? '?'}`;
}

/**
 * Valida le mosse dichiarate e ne calcola la proiezione sulla rosa.
 *
 * @param {object}   input
 * @param {object}   input.params                 parametri DB (tetti rosa)
 * @param {Array}    input.rosaRighe              righe rosa del team { giocatoreId, categoria, ruolo, eta, nome }
 * @param {Array}    input.contratti              contratti VALIDI del team { id, giocatoreId, tipo, valido, dataFine, durataContratto, importoOperazione, giocatore: { nome, active } }
 * @param {object}   input.nuovo                  giocatore acquistato { giocatoreId, ruolo, eta, categoria }
 * @param {number[]} [input.svincoliContrattoIds]
 * @param {number[]} [input.spostamentiGiocatoreIds]
 * @param {number}   [input.taglioContrattoId]
 * @returns {{ errori:string[], avvisi:string[], stato:object, caps:object, svincoli:Array, spostamenti:Array, taglio:object|null }}
 */
function validaMosse({
  params = {},
  rosaRighe = [],
  contratti = [],
  nuovo = null,
  svincoliContrattoIds = [],
  spostamentiGiocatoreIds = [],
  spostamentiFuoriRosaIds = [],
  taglioContrattoId = null,
} = {}) {
  const errori = [];
  const contrattiById = new Map(contratti.map((c) => [Number(c.id), c]));
  const rosaById = new Map(rosaRighe.map((r) => [Number(r.giocatoreId), r]));
  const nuovoId = nuovo ? Number(nuovo.giocatoreId) : null;

  // ── SVINCOLI (solo giocatori inattivi) ─────────────────────────────────────
  const svincoli = [];
  for (const cid of svincoliContrattoIds) {
    const c = contrattiById.get(Number(cid));
    if (!c || !c.valido) { errori.push(`Contratto #${cid}: non è un contratto valido della tua rosa.`); continue; }
    if (c.giocatore?.active !== false) {
      errori.push(`${_nome(c.giocatore)}: non è inattivo (fuori Serie A) — per un giocatore attivo si usa il taglio con penale.`);
      continue;
    }
    if (Number(c.giocatoreId) === nuovoId) { errori.push(`${_nome(c.giocatore)}: è il giocatore che stai acquistando.`); continue; }
    svincoli.push({
      contratto:   c,
      giocatoreId: Number(c.giocatoreId),
      daCategoria: rosaById.get(Number(c.giocatoreId))?.categoria || null,
      nome:        _nome(c.giocatore),
    });
  }

  // ── SPOSTAMENTI interni ────────────────────────────────────────────────────
  //  → U21: libera lo slot della categoria di provenienza (InRosa/FuoriRosa);
  //  → FuoriRosa: solo da InRosa, per liberare un posto IN ROSA (es. far entrare
  //    l'acquisto in Rosa restando dentro il tetto di ruolo).
  const CAT_LABEL = { InRosa: 'In Rosa', FuoriRosa: 'Fuori Rosa', U21: 'U21' };
  const spostamenti = [];
  const gruppi = [
    { ids: spostamentiGiocatoreIds,   aCategoria: 'U21' },
    { ids: spostamentiFuoriRosaIds,   aCategoria: 'FuoriRosa' },
  ];
  const giaSpostati = new Set();
  for (const { ids, aCategoria } of gruppi) {
    for (const gid of ids) {
      const r = rosaById.get(Number(gid));
      if (!r) { errori.push(`Giocatore #${gid}: non è nella tua rosa.`); continue; }
      if (Number(gid) === nuovoId) { errori.push(`${_nome(r)}: è il giocatore che stai acquistando.`); continue; }
      if (giaSpostati.has(Number(gid))) { errori.push(`${_nome(r)}: hai indicato due destinazioni diverse.`); continue; }
      if (r.categoria === aCategoria) { errori.push(`${_nome(r)}: è già in ${CAT_LABEL[aCategoria]}.`); continue; }
      if (aCategoria === 'U21' && (r.eta == null || Number(r.eta) > 21)) {
        errori.push(`${_nome(r)}: non è eleggibile per lo slot U21 (età ${r.eta ?? '—'}).`); continue;
      }
      if (aCategoria === 'FuoriRosa' && r.categoria !== 'InRosa') {
        errori.push(`${_nome(r)}: può andare in Fuori Rosa solo dalla Rosa (ora è in ${CAT_LABEL[r.categoria] || r.categoria}).`); continue;
      }
      giaSpostati.add(Number(gid));
      spostamenti.push({
        giocatoreId: Number(gid),
        daCategoria: r.categoria,
        aCategoria,
        nome:        _nome(r),
        ruolo:       r.ruolo,
      });
    }
  }

  const svincolatiIds = new Set(svincoli.map((s) => s.giocatoreId));
  for (const s of spostamenti) {
    if (svincolatiIds.has(s.giocatoreId)) errori.push(`${s.nome}: non puoi svincolarlo e spostarlo in ${CAT_LABEL[s.aCategoria]} nella stessa operazione.`);
  }

  // ── TAGLIO (giocatori attivi, con penale di lega) ──────────────────────────
  let taglio = null;
  if (taglioContrattoId) {
    const c = contrattiById.get(Number(taglioContrattoId));
    if (!c || !c.valido) errori.push(`Taglio #${taglioContrattoId}: non è un contratto valido della tua rosa.`);
    else if (c.tipo !== 'Acquisto') errori.push(`Taglio #${c.id}: puoi tagliare solo contratti di tipo Acquisto.`);
    else if (c.giocatore?.active === false) errori.push(`${_nome(c.giocatore)}: è inattivo — dichiara lo svincolo (con rimborso), non il taglio.`);
    else if (svincolatiIds.has(Number(c.giocatoreId))) errori.push(`${_nome(c.giocatore)}: è già dichiarato come svincolo.`);
    else if (Number(c.giocatoreId) === nuovoId) errori.push(`${_nome(c.giocatore)}: è il giocatore che stai acquistando.`);
    else {
      taglio = {
        contratto:   c,
        giocatoreId: Number(c.giocatoreId),
        daCategoria: rosaById.get(Number(c.giocatoreId))?.categoria || null,
        nome:        _nome(c.giocatore),
      };
    }
  }

  // ── Proiezione sullo stato FINALE ─────────────────────────────────────────
  const base = rosaSlots.indexRosa(
    rosaRighe.map((r) => ({ giocatoreId: r.giocatoreId, categoria: r.categoria, ruolo: r.ruolo, eta: r.eta }))
  );
  const rimozioni = [...svincolatiIds];
  if (taglio) rimozioni.push(taglio.giocatoreId);

  const finale = rosaSlots.applicaOperazioni(base, {
    rimozioni,
    spostamenti: spostamenti.map((s) => ({ giocatoreId: s.giocatoreId, aCategoria: s.aCategoria })),
    aggiunte: nuovo
      ? [{ giocatoreId: nuovo.giocatoreId, categoria: nuovo.categoria, ruolo: nuovo.ruolo, eta: nuovo.eta }]
      : [],
  });

  const check = rosaSlots.validaStatoFinale(finale, params);
  errori.push(...check.errori);

  return { errori, avvisi: check.avvisi, stato: check.stato, caps: check.caps, svincoli, spostamenti, taglio };
}

/** Sostituisce le mosse dichiarate su una proposta (dentro una transazione). */
async function salvaMosse(db, propostaId, { svincoli = [], spostamenti = [] } = {}) {
  await db.propostaMossaRosa.deleteMany({ where: { propostaId } });
  const rows = [
    ...svincoli.map((s) => ({
      propostaId,
      tipo:        TIPI.SVINCOLO,
      contrattoId: s.contratto.id,
      giocatoreId: s.giocatoreId,
      daCategoria: s.daCategoria || null,
      importo:     s.importo != null ? s.importo : null,
    })),
    ...spostamenti.map((s) => ({
      propostaId,
      tipo:        TIPI.SPOSTAMENTO,
      giocatoreId: s.giocatoreId,
      daCategoria: s.daCategoria || null,
      aCategoria:  s.aCategoria || 'U21',
    })),
  ];
  if (rows.length) await db.propostaMossaRosa.createMany({ data: rows });
}

module.exports = { TIPI, idsFromBody, validaMosse, salvaMosse };
