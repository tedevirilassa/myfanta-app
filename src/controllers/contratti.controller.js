// src/controllers/contratti.controller.js
'use strict';

const prisma                     = require('../lib/prisma');
const { logAction, sfRollbackSQL } = require('../services/log.service');
const { getRemainingContractYears } = require('../utils/contractUtils');

// ── POST /fanta/contratti/:id/taglia ────────────────────────────────────────
// Taglia un giocatore sotto contratto di tipo Acquisto.
// Costo: se anni_rimanenti > 1  →  (anni_rimanenti - 1) * stipendio
//        se anni_rimanenti <= 1 →  0
async function tagliaGiocatore(req, res) {
  const contrattoId = parseInt(req.params.id, 10);
  if (isNaN(contrattoId)) {
    return res.redirect('/fanta/rose?error=' + encodeURIComponent('ID contratto non valido.'));
  }

  try {
    // 1. Carica contratto
    const contratto = await prisma.contratto.findUnique({
      where:   { id: contrattoId },
      include: {
        giocatore:  true,
        fantaTeam:  { include: { user: { select: { id: true } } } },
      },
    });

    if (!contratto || !contratto.valido) {
      return res.redirect('/fanta/rose?error=' + encodeURIComponent('Contratto non trovato o già non valido.'));
    }

    // 2. Verifica appartenenza al team del presidente loggato
    if (contratto.fantaTeam.user?.id !== req.user.id) {
      return res.redirect('/fanta/rose?error=' + encodeURIComponent('Non puoi tagliare giocatori di un altro team.'));
    }

    // 3. Solo contratti di tipo Acquisto
    if (contratto.tipo !== 'Acquisto') {
      return res.redirect(
        `/fanta/rose/${contratto.fantaTeamId}?error=` +
        encodeURIComponent('Puoi tagliare solo giocatori con contratto di tipo Acquisto.'),
      );
    }

    // 4. Calcola costo
    const anniRim  = getRemainingContractYears(contratto.dataFine) ?? contratto.durataContratto ?? 0;
    const stipendio = contratto.importoOperazione ? Number(contratto.importoOperazione) : 0;
    const costo     = anniRim > 1 ? Math.round((anniRim - 1) * stipendio * 100) / 100 : 0;
    const valore    = contratto.giocatore.valore ? Number(contratto.giocatore.valore) : 0;

    // 5. Trova SituazioneFinanziaria
    const presNome = req.user.nickname || req.user.email;
    let sf = await prisma.situazioneFinanziaria.findFirst({
      where: { fantaTeamId: contratto.fantaTeamId },
    });
    if (!sf) {
      sf = await prisma.situazioneFinanziaria.findFirst({
        where: { nomePresidente: presNome },
      });
    }
    if (!sf) {
      return res.redirect(
        `/fanta/rose/${contratto.fantaTeamId}?error=` +
        encodeURIComponent('Situazione finanziaria non trovata per il tuo team.'),
      );
    }

    // 6. Verifica crediti sufficienti
    const creditiPre = Number(sf.crediti);
    if (costo > 0 && creditiPre < costo) {
      return res.redirect(
        `/fanta/rose/${contratto.fantaTeamId}?error=` +
        encodeURIComponent(
          `Crediti insufficienti: servono ${costo.toFixed(2)} M, disponibili ${creditiPre.toFixed(2)} M.`
        ),
      );
    }

    // 7. Transazione atomica
    const valoreRosePre         = Number(sf.valoreRose);
    const stipendiPre           = Number(sf.stipendi);
    const patrimonioPre         = Number(sf.patrimonio);
    const giocatoriTesseratiPre = sf.giocatoriTesserati;

    const creditiPost         = Math.round((creditiPre    - costo)    * 100) / 100;
    const valoreRosePost      = Math.round((valoreRosePre - valore)   * 100) / 100;
    const stipendiPost        = Math.round((stipendiPre   - stipendio) * 100) / 100;
    const patrimonioPost      = Math.round((patrimonioPre - costo - valore) * 100) / 100;
    const giocatoriTesseratiPost = Math.max(0, giocatoriTesseratiPre - 1);

    await prisma.$transaction(async (tx) => {
      // a) Invalida contratto
      await tx.contratto.update({
        where: { id: contrattoId },
        data:  { valido: false, destinazione: 'Svincolato' },
      });

      // b) Rimuovi dalla rosa
      await tx.rosaGiocatore.deleteMany({
        where: { fantaTeamId: contratto.fantaTeamId, giocatoreId: contratto.giocatoreId },
      });

      // c) Aggiorna SF
      await tx.situazioneFinanziaria.update({
        where: { id: sf.id },
        data: {
          crediti:            creditiPost,
          valoreRose:         valoreRosePost,
          stipendi:           stipendiPost,
          patrimonio:         patrimonioPost,
          giocatoriTesserati: giocatoriTesseratiPost,
        },
      });

      // d) Log contratto
      await tx.log.create({
        data: {
          azione:    'UPDATE',
          entita:    'contratto',
          entitaId:  contrattoId,
          dettaglio: JSON.stringify({
            tipo:          'taglio',
            giocatoreId:   contratto.giocatoreId,
            giocatoreNome: contratto.giocatore.nome,
            fantaTeamId:   contratto.fantaTeamId,
            anniRimanenti: anniRim,
            costo,
            stipendio,
          }),
          adminId: req.user.id,
        },
      });

      // e) Log SF
      await tx.log.create({
        data: {
          azione:    'UPDATE',
          entita:    'situazione_finanziaria',
          entitaId:  sf.id,
          dettaglio: JSON.stringify({
            tipo:          'taglio',
            contrattoId,
            giocatoreId:   contratto.giocatoreId,
            giocatoreNome: contratto.giocatore.nome,
            fantaTeamId:   contratto.fantaTeamId,
            anniRimanenti: anniRim,
            costo,
            pre:  { crediti: creditiPre, valoreRose: valoreRosePre, stipendi: stipendiPre, patrimonio: patrimonioPre, giocatoriTesserati: giocatoriTesseratiPre },
            post: { crediti: creditiPost, valoreRose: valoreRosePost, stipendi: stipendiPost, patrimonio: patrimonioPost, giocatoriTesserati: giocatoriTesseratiPost },
            rollbackSQL: sfRollbackSQL(sf.id, {
              crediti: creditiPre, valoreRose: valoreRosePre,
              stipendi: stipendiPre, patrimonio: patrimonioPre,
              giocatoriTesserati: giocatoriTesseratiPre,
            }),
          }),
          adminId: req.user.id,
        },
      });

      // f) MovimentoFinanziario se c'è un costo
      if (costo > 0) {
        await tx.movimentoFinanziario.create({
          data: {
            fantaTeamId: contratto.fantaTeamId,
            sfId:        sf.id,
            importo:     -costo,
            causale:     'ALTRO',
            contesto:    JSON.stringify({
              operazione:    'taglio',
              giocatoreNome: contratto.giocatore.nome,
              giocatoreId:   contratto.giocatoreId,
              contrattoId,
              anniRimanenti: anniRim,
              stipendio,
            }),
          },
        });
      }
    });

    return res.redirect(
      `/fanta/rose/${contratto.fantaTeamId}?message=` +
      encodeURIComponent(
        `${contratto.giocatore.nome} tagliato con successo.` +
        (costo > 0 ? ` Penale pagata: ${costo.toFixed(2)} M.` : ' Nessuna penale.')
      ),
    );

  } catch (err) {
    console.error('tagliaGiocatore error:', err.message);
    const ftId = req.params.fantaTeamId || '';
    return res.redirect(
      `/fanta/rose?error=` + encodeURIComponent('Errore durante il taglio: ' + err.message),
    );
  }
}

module.exports = { tagliaGiocatore };
