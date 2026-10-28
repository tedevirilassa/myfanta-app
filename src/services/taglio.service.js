// src/services/taglio.service.js
// Logica atomica di TAGLIO di un contratto, riutilizzabile da tutti i flussi.
//
// REGOLA DI LEGA (penale) — centralizzata in `utils/contractUtils.calcolaPenaleTaglio`:
//   - 1 anno residuo  → NESSUNA penale e NESSUN recupero dello stipendio;
//   - 2+ anni residui → 1 annualità di stipendio per OGNI anno oltre il primo
//                       (2 anni → 1 stipendio, 3 anni → 2 stipendi, ...).
//
// Chi usa questo modulo:
//   - `controllers/contratti.controller.js`   → taglio diretto dal presidente;
//   - `controllers/richiesta-taglio.controller.js` → approvazione admin di una richiesta;
//   - `services/acquisti-differiti.service.js` → taglio dichiarato che si esegue
//     all'apertura del mercato per far posto a un acquisto a mercato chiuso.

'use strict';

const prisma = require('../lib/prisma');
const { sfRollbackSQL }                = require('./log.service');
const { calcolaPenaleTaglio }          = require('../utils/contractUtils');
const { modificaCreditiTeam, CAUSALI } = require('./finanze.service');
const { withMovimentoNotifiche }       = require('./notifiche-movimento.service');

/**
 * Esegue il taglio di un contratto (contratto invalidato + riga rosa eliminata +
 * penale addebitata + SituazioneFinanziaria e log aggiornati).
 *
 * Non verifica l'appartenenza al team: il chiamante deve farlo se necessario.
 * Lancia in caso di errore; restituisce i dati del taglio in caso di successo.
 *
 * @param {number} contrattoId  id del contratto da tagliare (può essere omesso se
 *                              viene passato `opts.contratto`)
 * @param {number} userId       id utente che esegue l'operazione (adminId di log/movimenti)
 * @param {object} [opts]
 * @param {object} [opts.tx]            execution client di una TRANSACTION già aperta:
 *                                      in quel caso il taglio partecipa alla transazione
 *                                      esterna (nessuna transazione annidata).
 * @param {object} [opts.contratto]     contratto già caricato (con `giocatore`) per non
 *                                      rileggerlo dentro la tx esterna.
 * @param {string} [opts.destinazione]  valore di `destinazione` scritto sul contratto
 *                                      (default 'Svincolato').
 * @param {boolean}[opts.checkCapienza] false → addebita la penale anche se i crediti
 *                                      non bastano (default true).
 * @param {string} [opts.tipoTaglio]    campo `tipo` nel dettaglio del log (default 'taglio').
 * @param {object} [opts.extraLog]      oggetto mergiato nel dettaglio del log.
 * @returns {Promise<{giocatoreNome:string, costo:number, anniRim:number, stipendio:number}>}
 */
async function eseguiTaglioCore(contrattoId, userId, opts = {}) {
  const _read = opts.tx || prisma;

  const contratto = opts.contratto || await prisma.contratto.findUnique({
    where:   { id: contrattoId },
    include: { giocatore: true },
  });

  if (!contratto || !contratto.valido) {
    throw new Error('Contratto non trovato o già non valido.');
  }
  if (contratto.tipo !== 'Acquisto') {
    throw new Error('Puoi tagliare solo giocatori con contratto di tipo Acquisto.');
  }

  const idContratto = contrattoId || contratto.id;

  const { anniRim, stipendio, penale: costo } = calcolaPenaleTaglio(contratto);
  const valore = contratto.giocatore.valore ? Number(contratto.giocatore.valore) : 0;

  const sf = await _read.situazioneFinanziaria.findFirst({
    where: { fantaTeamId: contratto.fantaTeamId },
  });
  if (!sf) throw new Error('Situazione finanziaria non trovata per il team.');

  const creditiPre            = Number(sf.crediti);
  const valoreRosePre         = Number(sf.valoreRose);
  const stipendiPre           = Number(sf.stipendi);
  const patrimonioPre         = Number(sf.patrimonio);
  const giocatoriTesseratiPre = sf.giocatoriTesserati;

  if (costo > 0 && opts.checkCapienza !== false && creditiPre < costo) {
    throw new Error(`Crediti insufficienti: servono ${costo.toFixed(2)} M, disponibili ${creditiPre.toFixed(2)} M.`);
  }

  // Con una transazione esterna la usiamo così com'è, altrimenti ne apriamo una nuova.
  const _esegui = opts.tx ? (fn) => fn(opts.tx) : (fn) => prisma.$transaction(fn);

  await withMovimentoNotifiche(async () => {
    await _esegui(async (tx) => {
      await tx.contratto.update({
        where: { id: idContratto },
        data:  { valido: false, destinazione: opts.destinazione || 'Svincolato' },
      });

      await tx.rosaGiocatore.deleteMany({
        where: { fantaTeamId: contratto.fantaTeamId, giocatoreId: contratto.giocatoreId },
      });

      if (costo > 0) {
        await modificaCreditiTeam(tx, {
          sfId:            sf.id,
          fantaTeamId:     contratto.fantaTeamId,
          deltaCrediti:    -costo,
          deltaStipendi:   -stipendio,
          deltaPatrimonio: -(costo + valore),
          causale:         CAUSALI.PENALE_TAGLIO,
          contesto: {
            operazione:      'taglio',
            giocatoreNome:   contratto.giocatore.nome,
            giocatoreId:     contratto.giocatoreId,
            contrattoId:     idContratto,
            anniRimanenti:   anniRim,
            stipendio,
            valoreGiocatore: valore,
            costoPenale:     costo,
          },
          adminId:       userId,
          checkCapienza: opts.checkCapienza !== false,
        });

        await tx.situazioneFinanziaria.update({
          where: { id: sf.id },
          data: {
            valoreRose:         Math.round((valoreRosePre - valore) * 100) / 100,
            giocatoriTesserati: Math.max(0, giocatoriTesseratiPre - 1),
          },
        });
      } else {
        await tx.situazioneFinanziaria.update({
          where: { id: sf.id },
          data: {
            stipendi:           Math.round((stipendiPre   - stipendio) * 100) / 100,
            patrimonio:         Math.round((patrimonioPre - valore)    * 100) / 100,
            valoreRose:         Math.round((valoreRosePre - valore)    * 100) / 100,
            giocatoriTesserati: Math.max(0, giocatoriTesseratiPre - 1),
          },
        });
      }

      await tx.log.create({
        data: {
          azione:    'UPDATE',
          entita:    'contratto',
          entitaId:  idContratto,
          dettaglio: JSON.stringify({
            tipo:          opts.tipoTaglio || 'taglio',
            giocatoreId:   contratto.giocatoreId,
            giocatoreNome: contratto.giocatore.nome,
            fantaTeamId:   contratto.fantaTeamId,
            anniRimanenti: anniRim,
            costo,
            stipendio,
            ...(opts.extraLog || {}),
            rollbackSQL:   sfRollbackSQL(sf.id, {
              crediti:            creditiPre,
              valoreRose:         valoreRosePre,
              stipendi:           stipendiPre,
              patrimonio:         patrimonioPre,
              giocatoriTesserati: giocatoriTesseratiPre,
            }),
          }),
          adminId: userId,
        },
      });
    });
  });

  return {
    giocatoreNome: contratto.giocatore.nome,
    costo,
    anniRim,
    stipendio,
  };
}

module.exports = { eseguiTaglioCore };
