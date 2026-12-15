// src/services/svincolo-inattivo.service.js
// Svincolo di un giocatore INATTIVO (non più in Serie A) dichiarato dal
// presidente su un acquisto a MERCATO CHIUSO: si esegue alla decorrenza,
// insieme all'ingresso del nuovo acquisto (job `acquisti-differiti`).
//
// RIMBORSO (regola di lega, come per la cessione P2P):
//   - ultimo valore TM del giocatore (`giocatori.valore`, con fallback
//     sull'ultima quotazione disponibile);
//   - + una quota dell'annualità di stipendio: 100% in sessione estiva,
//     50% in sessione invernale (`utils/contractUtils.calcolaRimborsoStipendio`).
//   - Nessuna penale: non è un taglio.
// Solo i contratti `Acquisto` generano rimborso; i `Prestito` vengono chiusi
// senza movimenti finanziari.

'use strict';

const { modificaCreditiTeam, CAUSALI } = require('./finanze.service');
const { sfRollbackSQL }                = require('./log.service');
const { calcolaRimborsoStipendio }     = require('../utils/contractUtils');

const r2 = (n) => Math.round(Number(n) * 100) / 100;

/** Ultimo valore TM disponibile per il contratto (fallback su `quotazioni`). */
async function _ultimoValore(db, contratto) {
  const valore = contratto?.giocatore?.valore != null ? Number(contratto.giocatore.valore) : 0;
  if (valore > 0) return valore;
  const q = await db.quotazione.findFirst({
    where:   { giocatoreId: contratto.giocatoreId },
    orderBy: { createdAt: 'desc' },
    select:  { valore: true },
  });
  return q?.valore != null ? Number(q.valore) : 0;
}

/**
 * Rimborso dello svincolo di un giocatore inattivo.
 * @param {object} db               client Prisma (o tx)
 * @param {object} contratto        contratto con `giocatore`
 * @param {string} [dataDecorrenza] "MM-YYYY" della decorrenza (per la % stipendio)
 */
async function calcolaRimborsoSvincolo(db, contratto, dataDecorrenza) {
  const isAcquisto = contratto?.tipo === 'Acquisto';
  const valore     = isAcquisto ? await _ultimoValore(db, contratto) : 0;
  const stipendio  = isAcquisto ? Number(contratto.importoOperazione || 0) : 0;
  const rimborsoStipendio = isAcquisto ? calcolaRimborsoStipendio(stipendio, dataDecorrenza) : 0;
  return {
    isAcquisto,
    valore,
    stipendio,
    rimborsoStipendio,                       // quota stipendio (100% / 50%)
    totale: r2(valore + rimborsoStipendio),  // crediti accreditati
  };
}

/**
 * Esegue lo svincolo (contratto invalidato + riga rosa eliminata + rimborso
 * accreditato + SF/log aggiornati) dentro una transazione già aperta.
 *
 * @param {object} tx        transaction client
 * @param {object} contratto contratto con `giocatore` (deve essere ancora valido)
 * @param {object} opts
 * @param {number} opts.userId
 * @param {string} [opts.decorrenza]   "MM-YYYY" della decorrenza
 * @param {string} [opts.destinazione] valore scritto su `contratti.destinazione`
 * @param {object} [opts.extraLog]     mergiato nel dettaglio del log
 */
async function eseguiSvincoloInattivoCore(tx, contratto, opts = {}) {
  const { userId, decorrenza, extraLog } = opts;
  if (!contratto || !contratto.valido) throw new Error('Contratto non trovato o già non valido.');
  if (!contratto.giocatore)            throw new Error('Giocatore non caricato sul contratto.');
  if (contratto.giocatore.active) {
    throw new Error(`${contratto.giocatore.nome} è di nuovo in Serie A: svincolo annullato.`);
  }

  const sf = await tx.situazioneFinanziaria.findFirst({ where: { fantaTeamId: contratto.fantaTeamId } });
  if (!sf) throw new Error('Situazione finanziaria non trovata per il team.');

  const rimb = await calcolaRimborsoSvincolo(tx, contratto, decorrenza);

  const pre = {
    crediti:            Number(sf.crediti),
    valoreRose:         Number(sf.valoreRose),
    stipendi:           Number(sf.stipendi),
    patrimonio:         Number(sf.patrimonio),
    giocatoriTesserati: sf.giocatoriTesserati,
  };

  await tx.contratto.update({
    where: { id: contratto.id },
    data:  { valido: false, destinazione: opts.destinazione || 'Svincolo inattivo (mercato chiuso)' },
  });
  await tx.rosaGiocatore.deleteMany({
    where: { fantaTeamId: contratto.fantaTeamId, giocatoreId: contratto.giocatoreId },
  });

  if (rimb.totale > 0) {
    await modificaCreditiTeam(tx, {
      sfId:            sf.id,
      fantaTeamId:     contratto.fantaTeamId,
      deltaCrediti:    +rimb.totale,
      deltaStipendi:   -rimb.stipendio,
      deltaPatrimonio: +rimb.rimborsoStipendio,
      causale:         CAUSALI.SVINCOLO_RIMBORSO,
      contesto: {
        operazione:    'svincolo-inattivo-mercato-chiuso',
        contrattoId:   contratto.id,
        giocatoreId:   contratto.giocatoreId,
        giocatoreNome: contratto.giocatore.nome,
        quotazione:    rimb.valore,
        stipendio:     rimb.stipendio,
        rimborsoStipendio: rimb.rimborsoStipendio,
        rimborsoTotale:    rimb.totale,
        decorrenza:    decorrenza || null,
        motivo:        'inattivo - non presente in Serie A',
      },
      adminId:         userId,
      checkCapienza:   false,
    });
  }

  // NOTA: come nello svincolo inattivi dell'admin (`approveSvincoliInattivi`) NON
  // si toccano `valoreRose`/`giocatoriTesserati`: lo svincolo muove solo crediti,
  // stipendi e patrimonio. Manteniamo la stessa regola per non introdurre due
  // contabilità diverse per lo stesso tipo di operazione.
  await tx.log.create({
    data: {
      azione:   'DELETE',
      entita:   'contratto',
      entitaId: contratto.id,
      dettaglio: JSON.stringify({
        tipo:          'svincolo-giocatore-inattivo-decorrenza',
        contrattoId:   contratto.id,
        contrattoTipo: contratto.tipo,
        giocatoreId:   contratto.giocatoreId,
        giocatoreNome: contratto.giocatore.nome,
        fantaTeamId:   contratto.fantaTeamId,
        categoriaRosa: opts.daCategoria || null,
        quotazione:    rimb.valore,
        stipendio:     rimb.stipendio,
        rimborsoStipendio: rimb.rimborsoStipendio,
        rimborsoTotale:    rimb.totale,
        decorrenza:    decorrenza || null,
        ...(extraLog || {}),
        rollbackSQL:   sfRollbackSQL(sf.id, pre),
      }),
      adminId: userId,
    },
  });

  return {
    contrattoId:   contratto.id,
    giocatoreId:   contratto.giocatoreId,
    giocatoreNome: contratto.giocatore.nome,
    ruolo:         contratto.giocatore.ruolo,
    daCategoria:   opts.daCategoria || null,
    ...rimb,
  };
}

module.exports = { calcolaRimborsoSvincolo, eseguiSvincoloInattivoCore };
