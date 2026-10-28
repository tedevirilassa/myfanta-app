// src/services/scambio.service.js
// Scambio P2P: due cessioni opposte eseguite in un'unica transazione.
//
// Lo scambio serve a muovere giocatori quando entrambe le rose sono piene: ai
// fini economici restano DUE cessioni indipendenti (ognuna con prezzo, durata e
// stipendio propri e con il range di prezzo di mercato), mentre ai fini degli
// slot è un'unica operazione in cui lo slot liberato da una cessione è quello
// occupato dall'altra.
//
// Le mosse di "assestamento" (promozioni/retrocessioni interne) sono dichiarate
// dai presidenti e validate sullo stato FINALE della rosa, non passo-passo:
// vedere services/rosa-slots.service.js.
'use strict';

const prisma            = require('../lib/prisma');
const slots             = require('./rosa-slots.service');
const {
  calcolaStipendio,
  isDecorrenzaEstiva,
  calcolaRimborsoStipendio,
} = require('../utils/contractUtils');

const CATEGORIE_VALIDE = slots.CATEGORIE;

// ── Prezzo di mercato ammesso per un lato ────────────────────────────────────
function rangePrezzo(valoreRiferimento, params = {}) {
  const minPct = parseFloat(params.contratto_prezzo_min_pct || '0.60');
  const maxPct = parseFloat(params.contratto_prezzo_max_pct || '1.40');
  const val    = Number(valoreRiferimento);
  return {
    minPct,
    maxPct,
    min: Math.round(val * minPct * 100) / 100,
    max: Math.round(val * maxPct * 100) / 100,
  };
}

function durataAmmessa(params = {}) {
  return {
    min: parseInt(params.contratto_durata_min || '1', 10),
    max: parseInt(params.contratto_durata_max || '3', 10),
  };
}

function pctStipendioCorrente(params = {}) {
  return isDecorrenzaEstiva(null)
    ? parseFloat(params.stipendio_percentuale || '0.10')
    : parseFloat(params.stipendio_percentuale_invernale || '0.05');
}

// ── Caricamento contesto ─────────────────────────────────────────────────────
/**
 * Carica scambio + lati + mosse + rose + contratti ceduti + SF dei due team.
 * Va usato DENTRO la transazione di esecuzione per validare dati freschi.
 */
async function caricaDati(db, scambioId) {
  const scambio = await db.scambio.findUnique({
    where:   { id: Number(scambioId) },
    include: { lati: true, movimenti: true },
  });
  if (!scambio) return null;

  const teamIds = [scambio.proponenteId, scambio.controparteId];
  const giocatoreIds = [
    ...scambio.lati.map(l => l.giocatoreId),
    ...scambio.movimenti.map(m => m.giocatoreId),
  ];

  const [teamRows, giocatori, rosaRows, contratti, sfRows, quotazioni] = await Promise.all([
    db.fantaTeam.findMany({
      where:  { id: { in: teamIds } },
      select: { id: true, nome: true, user: { select: { id: true, nickname: true } } },
    }),
    db.giocatore.findMany({
      where:  { id: { in: giocatoreIds } },
      select: { id: true, nome: true, ruolo: true, eta: true, squadra: true },
    }),
    db.rosaGiocatore.findMany({
      where:  { fantaTeamId: { in: teamIds } },
      include: { giocatore: { select: { id: true, nome: true, ruolo: true, eta: true } } },
    }),
    db.contratto.findMany({
      where:  { fantaTeamId: { in: teamIds }, tipo: 'Acquisto', valido: true },
      select: { id: true, fantaTeamId: true, giocatoreId: true, importoOperazione: true, dataFine: true, durataContratto: true },
    }),
    db.situazioneFinanziaria.findMany({
      where:  { fantaTeamId: { in: teamIds } },
      select: { id: true, fantaTeamId: true, crediti: true, updatedAt: true },
      orderBy:{ updatedAt: 'desc' },
    }),
    db.quotazione.findMany({
      where:  { giocatoreId: { in: giocatoreIds } },
      select: { giocatoreId: true, valore: true, createdAt: true },
      orderBy:{ createdAt: 'desc' },
    }),
  ]);

  const teamById = new Map(teamRows.map(t => [t.id, t]));
  const giocatoreById = new Map(giocatori.map(g => [g.id, g]));
  const quotazioneByGiocatore = new Map();
  for (const q of quotazioni) {
    if (!quotazioneByGiocatore.has(q.giocatoreId)) quotazioneByGiocatore.set(q.giocatoreId, Number(q.valore));
  }
  const sfByTeam = new Map();
  for (const sf of sfRows) {
    if (!sfByTeam.has(sf.fantaTeamId)) sfByTeam.set(sf.fantaTeamId, sf); // ordinate per updatedAt desc
  }

  const rose = {};
  for (const tid of teamIds) rose[tid] = [];
  for (const r of rosaRows) {
    rose[r.fantaTeamId].push({
      giocatoreId: r.giocatoreId,
      categoria:   r.categoria,
      ruolo:       r.giocatore?.ruolo,
      eta:         r.giocatore?.eta,
    });
  }

  const lati = scambio.lati.map(l => {
    const g = giocatoreById.get(l.giocatoreId);
    return {
      ...l,
      importoOfferta:    l.importoOfferta == null ? null : Number(l.importoOfferta),
      valoreRiferimento: Number(l.valoreRiferimento),
      giocatore:         g ? { id: g.id, nome: g.nome, ruolo: g.ruolo, eta: g.eta, squadra: g.squadra } : null,
      quotazione:        quotazioneByGiocatore.get(l.giocatoreId) ?? Number(l.valoreRiferimento),
      contrattoCeduto:   contratti.find(c => c.fantaTeamId === l.daTeamId && c.giocatoreId === l.giocatoreId) || null,
      daTeam:            teamById.get(l.daTeamId) || null,
      aTeam:             teamById.get(l.aTeamId) || null,
    };
  });

  const movimenti = scambio.movimenti.map(m => {
    const g = giocatoreById.get(m.giocatoreId);
    return {
      ...m,
      giocatore: g ? { id: g.id, nome: g.nome, ruolo: g.ruolo, eta: g.eta } : null,
      rosaAttuale: (rose[m.fantaTeamId] || []).find(r => r.giocatoreId === m.giocatoreId)?.categoria || null,
    };
  });

  return {
    scambio,
    lati,
    movimenti,
    rose,
    sf:        Object.fromEntries(teamIds.map(id => [id, sfByTeam.get(id) || null])),
    teams:     Object.fromEntries(teamIds.map(id => [id, teamById.get(id) || null])),
    contratti,
  };
}

// ── Validazione termini di un lato (prezzo, durata, categoria) ───────────────
function validaTerminiLato(lato, params, etichetta) {
  const errori = [];
  const pre  = etichetta || `Giocatore ${lato.giocatore?.nome || '#' + lato.giocatoreId}`;

  if (!lato.giocatore) {
    errori.push(`${pre}: giocatore inesistente.`);
    return errori;
  }
  if (!lato.contrattoCeduto) {
    errori.push(`${pre} non risulta in rosa (contratto Acquisto valido) nel team che lo cede.`);
  }

  const range = rangePrezzo(lato.valoreRiferimento, params);
  if (lato.importoOfferta == null || isNaN(lato.importoOfferta)) {
    errori.push(`${pre}: manca il prezzo dell'offerta.`);
  } else if (lato.importoOfferta < range.min || lato.importoOfferta > range.max) {
    errori.push(`${pre}: l'offerta deve essere tra ${range.min.toFixed(2)} M e ${range.max.toFixed(2)} M (${Math.round(range.minPct * 100)}%–${Math.round(range.maxPct * 100)}% del valore di mercato ${lato.valoreRiferimento.toFixed(2)} M).`);
  }

  const dur = durataAmmessa(params);
  if (lato.anniContratto == null || isNaN(lato.anniContratto) || lato.anniContratto < dur.min || lato.anniContratto > dur.max) {
    errori.push(`${pre}: la durata del contratto deve essere tra ${dur.min} e ${dur.max} anni.`);
  }

  if (!CATEGORIE_VALIDE.includes(lato.categoriaProposta)) {
    errori.push(`${pre}: destinazione non valida (${CATEGORIE_VALIDE.join(' / ')}).`);
  } else if (lato.categoriaProposta === 'U21' && !slots.puoStareInU21(lato.giocatore.eta)) {
    errori.push(`${pre} non è eleggibile per lo slot U21 (età: ${lato.giocatore.eta ?? '—'}).`);
  }

  return errori;
}

// ── Validazione delle mosse interne di un team ───────────────────────────────
function validaMosse({ movimenti, teamId, rosaMap, giocatoriVietati, params }) {
  const errori = [];
  const miei = movimenti.filter(m => m.fantaTeamId === teamId);
  const visti = new Set();

  for (const m of miei) {
    const nome = m.giocatore?.nome || `#${m.giocatoreId}`;
    if (giocatoriVietati.has(Number(m.giocatoreId))) {
      errori.push(`${nome} è coinvolto nel trasferimento e non può essere spostato.`);
      continue;
    }
    if (visti.has(Number(m.giocatoreId))) {
      errori.push(`${nome} compare in più di una mossa di assestamento.`);
      continue;
    }
    visti.add(Number(m.giocatoreId));

    const cur = rosaMap.get(Number(m.giocatoreId));
    if (!cur) {
      errori.push(`${nome} non è in rosa.`);
      continue;
    }
    if (cur.categoria !== m.daCategoria) {
      errori.push(`${nome} è in ${slots.etichettaCategoria(cur.categoria)}, non in ${slots.etichettaCategoria(m.daCategoria)}.`);
    }
    if (!CATEGORIE_VALIDE.includes(m.aCategoria)) {
      errori.push(`${nome}: destinazione non valida (${m.aCategoria}).`);
    } else if (m.aCategoria === m.daCategoria) {
      errori.push(`${nome} è già in ${slots.etichettaCategoria(m.aCategoria)}.`);
    } else if (m.aCategoria === 'U21' && !slots.puoStareInU21(cur.eta)) {
      errori.push(`${nome} non può andare in U21 (età: ${cur.eta ?? '—'}).`);
    }
  }

  return errori;
}

/**
 * Validazione completa di uno scambio.
 * @param {object} dati  risultato di caricaDati()
 * @param {object} params parametri DB
 * @param {object} [opts]
 * @param {boolean} [opts.completo=true] false → valida solo il lato del proponente
 *        (alla creazione la controparte non ha ancora fissato prezzo/durata)
 * @returns {{errori:string[], avvisi:string[], stati:object, caps:object, flussi:object}}
 */
function validaScambio(dati, params = {}, opts = {}) {
  const completo = opts.completo !== false;
  const errori = [];
  const avvisi = [];
  const caps   = slots.getCaps(params);
  const { scambio, lati } = dati;

  if (lati.length !== 2) {
    return { errori: ['Lo scambio deve avere esattamente due lati.'], avvisi: [], stati: {}, caps, flussi: {} };
  }

  // 1) Termini dei lati
  const latiDaValidare = completo
    ? lati
    : lati.filter(l => l.aTeamId === scambio.proponenteId);
  for (const lato of latiDaValidare) {
    errori.push(...validaTerminiLato(lato, params));
  }

  // 2) Mosse di assestamento + stato finale, per ciascuna squadra
  const stati = {};
  const flussi = {};
  const pct = pctStipendioCorrente(params);

  for (const teamId of [scambio.proponenteId, scambio.controparteId]) {
    // Alla creazione la controparte non ha ancora fissato prezzo, durata e
    // categoria: il suo stato finale va validato solo al momento della risposta.
    if (!completo && teamId !== scambio.proponenteId) continue;

    const cede   = lati.find(l => l.daTeamId === teamId);
    const riceve = lati.find(l => l.aTeamId === teamId);
    if (!cede || !riceve) {
      errori.push(`Configurazione scambio incompleta per il team #${teamId}.`);
      continue;
    }

    const rosaMap = slots.indexRosa(dati.rose[teamId] || []);
    const vietati = new Set([Number(cede.giocatoreId), Number(riceve.giocatoreId)]);
    const movTeam = (dati.movimenti || []).filter(m => m.fantaTeamId === teamId);
    errori.push(...validaMosse({ movimenti: dati.movimenti || [], teamId, rosaMap, giocatoriVietati: vietati, params }));

    // Stato finale: il ricevuto entra nella categoria scelta da chi lo riceve
    const categoriaDest = riceve.categoriaProposta || rosaMap.get(Number(riceve.giocatoreId))?.categoria;
    if (!CATEGORIE_VALIDE.includes(categoriaDest)) {
      errori.push(`Categoria di destinazione mancante per ${riceve.giocatore?.nome || 'il giocatore ricevuto'}.`);
    }

    const statoSimulato = slots.applicaOperazioni(rosaMap, {
      rimozioni:   [Number(cede.giocatoreId)],
      aggiunte:    [{
        giocatoreId: Number(riceve.giocatoreId),
        categoria:   categoriaDest,
        ruolo:       riceve.giocatore?.ruolo,
        eta:         riceve.giocatore?.eta,
      }],
      spostamenti: movTeam.map(m => ({ giocatoreId: Number(m.giocatoreId), aCategoria: m.aCategoria })),
    });

    const esito = slots.validaStatoFinale(statoSimulato, params);
    errori.push(...esito.errori.map(e => `[${dati.teams[teamId]?.nome || 'team ' + teamId}] ${e}`));
    avvisi.push(...esito.avvisi.map(a => `[${dati.teams[teamId]?.nome || 'team ' + teamId}] ${a}`));
    stati[teamId] = esito.stato;

    // 3) Flusso crediti netto (i due trasferimenti sono simultanei)
    const rimborso = cede.contrattoCeduto
      ? calcolaRimborsoStipendio(Number(cede.contrattoCeduto.importoOperazione || 0), null)
      : 0;
    const stipendio = calcolaStipendio(riceve.quotazione, pct);
    const incasso = (cede.importoOfferta || 0) + rimborso;
    const esborso = (riceve.importoOfferta || 0) + stipendio;
    const crediti = Number(dati.sf[teamId]?.crediti || 0);
    flussi[teamId] = { incasso, esborso, netto: incasso - esborso, crediti, dopo: crediti + incasso - esborso };

    if (completo && flussi[teamId].dopo < 0) {
      errori.push(`[${dati.teams[teamId]?.nome || 'team ' + teamId}] Crediti insufficienti: hai ${crediti.toFixed(2)} M, al netto dello scambio servono ${(-flussi[teamId].netto).toFixed(2)} M.`);
    }
  }

  return { errori, avvisi, stati, caps, flussi };
}

/** Scadenza automatica delle proposte non risposte (controllo lazy) */
async function scadiScambiScaduti() {
  try {
    await prisma.scambio.updateMany({
      where: { stato: 'PENDING', scadenzaAt: { lt: new Date() } },
      data:  { stato: 'EXPIRED' },
    });
  } catch (err) {
    console.error('[scambio] scadenza scambi error:', err.message);
  }
}

module.exports = {
  rangePrezzo,
  durataAmmessa,
  pctStipendioCorrente,
  caricaDati,
  validaTerminiLato,
  validaMosse,
  validaScambio,
  scadiScambiScaduti,
};
