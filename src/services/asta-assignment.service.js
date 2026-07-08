// src/services/asta-assignment.service.js
'use strict';

/**
 * Algoritmo di assegnazione a cascata per l'asta settimanale.
 *
 * @param {Array}  nominations        – lista nomination (con giocatore.nome, giocatore.ruolo, ecc.)
 * @param {Map}    offertePerGiocatore – Map<giocatoreId, sortedOffer[]>
 *                   Ogni offerta: { giocatoreId, userId, fantaTeamId, importo, priorita,
 *                                   presidenteNome, teamNome, giocatoreNome, _vmr, createdAt }
 *                   Pre-ordinata per: importo DESC, _vmr ASC, createdAt ASC
 * @param {Map}    sfCrediti           – Map<fantaTeamId, number> crediti disponibili
 * @param {number} stipendioPct        – es. 0.10 o 0.05
 *
 * @returns {{ assignments: Map<gId, offer>, cascadeLog: object[] }}
 */
function computeAssignments(nominations, offertePerGiocatore, sfCrediti, stipendioPct) {
  // Indici correnti per ogni giocatore nella coda offerte
  const offerIdx   = new Map(); // giocatoreId -> number
  // Assegnazione corrente: giocatoreId -> offer object
  const assignments = new Map();
  const cascadeLog  = [];

  // Step 1: assegnazione iniziale (miglior offerente)
  for (const nom of nominations) {
    const gId  = nom.giocatoreId;
    const pool = offertePerGiocatore.get(gId) || [];
    if (pool.length > 0) {
      assignments.set(gId, pool[0]);
      offerIdx.set(gId, 0);
    }
  }

  // Step 2: cascata iterativa
  let changed = true;
  let safety  = 0;

  while (changed && safety++ < 200) {
    changed = false;

    // Calcola impegno totale per fantaTeamId
    // stipendio = valore TM × stipendioPct (NON prezzo offerta)
    const commitments = new Map();
    for (const [, offer] of assignments) {
      const stipendio = Math.round((offer.valoreGiocatore ?? offer.importo) * stipendioPct * 100) / 100;
      const ctot = Math.round((offer.importo + stipendio) * 100) / 100;
      commitments.set(offer.fantaTeamId, (commitments.get(offer.fantaTeamId) || 0) + ctot);
    }

    // Trova il primo presidente che supera il budget
    for (const [ftId, total] of commitments) {
      const crediti = sfCrediti.get(ftId) ?? Infinity;
      if (total > crediti + 0.005) {
        // Giocatori vinti da questo presidente, ordinati per: priorita DESC (meno importanti prima)
        // then importo ASC (meno costosi prima, a parità di priorità)
        const myWins = [];
        for (const [gId, offer] of assignments) {
          if (offer.fantaTeamId === ftId) myWins.push({ gId, offer });
        }
        myWins.sort((a, b) => {
          const pA = a.offer.priorita ?? 9999;
          const pB = b.offer.priorita ?? 9999;
          if (pA !== pB) return pB - pA; // priorità più alta numericamente = meno importante
          return a.offer.importo - b.offer.importo;
        });

        // Taglia il meno importante fino a rientrare nel budget
        for (const { gId, offer } of myWins) {
          if ((commitments.get(ftId) || 0) <= crediti + 0.005) break;

          const stipendio = Math.round((offer.valoreGiocatore ?? offer.importo) * stipendioPct * 100) / 100;
          const ctot = Math.round((offer.importo + stipendio) * 100) / 100;
          commitments.set(ftId, Math.round(((commitments.get(ftId) || 0) - ctot) * 100) / 100);

          cascadeLog.push({
            tipo:        'DROP',
            presidente:  offer.presidenteNome,
            team:        offer.teamNome,
            giocatore:   offer.giocatoreNome,
            priorita:    offer.priorita,
            offerta:     offer.importo,
            totalePre:   total,
            crediti,
          });

          const pool    = offertePerGiocatore.get(gId) || [];
          const nextIdx = (offerIdx.get(gId) ?? 0) + 1;

          if (nextIdx < pool.length) {
            offerIdx.set(gId, nextIdx);
            assignments.set(gId, pool[nextIdx]);
            cascadeLog.push({
              tipo:       'SUBENTRO',
              presidente: pool[nextIdx].presidenteNome,
              team:       pool[nextIdx].teamNome,
              giocatore:  offer.giocatoreNome,
              importo:    pool[nextIdx].importo,
            });
          } else {
            assignments.delete(gId);
            offerIdx.delete(gId);
            cascadeLog.push({
              tipo:      'NO_WINNER',
              giocatore: offer.giocatoreNome,
            });
          }

          changed = true;
          break; // ricomincia dall'outer while dopo ogni singolo drop
        }

        if (changed) break; // ricomincia loop commitments da capo
      }
    }
  }

  return { assignments, cascadeLog };
}

module.exports = { computeAssignments };
