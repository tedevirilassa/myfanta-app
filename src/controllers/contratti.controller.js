// src/controllers/contratti.controller.js
'use strict';

const prisma                     = require('../lib/prisma');
const { logAction, sfRollbackSQL } = require('../services/log.service');
const { getRemainingContractYears } = require('../utils/contractUtils');
const { modificaCreditiTeam, CAUSALI } = require('../services/finanze.service');
const { withMovimentoNotifiche }       = require('../services/notifiche-movimento.service');

// ── Logica atomica di taglio riutilizzabile dall'admin ───────────────────────
// Chiamata con l'id del contratto e l'id dell'utente che esegue l'operazione.
// Non verifica l'appartenenza al team (il chiamante deve farlo se necessario).
// Lancia in caso di errore, restituisce { giocatoreNome, costo } in caso di successo.
async function _eseguiTaglioCore(contrattoId, userId) {
  const contratto = await prisma.contratto.findUnique({
    where:   { id: contrattoId },
    include: { giocatore: true },
  });

  if (!contratto || !contratto.valido) {
    throw new Error('Contratto non trovato o già non valido.');
  }
  if (contratto.tipo !== 'Acquisto') {
    throw new Error('Puoi tagliare solo giocatori con contratto di tipo Acquisto.');
  }

  const anniRim   = getRemainingContractYears(contratto.dataFine) ?? contratto.durataContratto ?? 0;
  const stipendio = contratto.importoOperazione ? Number(contratto.importoOperazione) : 0;
  const costo     = anniRim > 1 ? Math.round((anniRim - 1) * stipendio * 100) / 100 : 0;
  const valore    = contratto.giocatore.valore ? Number(contratto.giocatore.valore) : 0;

  const sf = await prisma.situazioneFinanziaria.findFirst({
    where: { fantaTeamId: contratto.fantaTeamId },
  });
  if (!sf) throw new Error('Situazione finanziaria non trovata per il team.');

  const creditiPre            = Number(sf.crediti);
  const valoreRosePre         = Number(sf.valoreRose);
  const stipendiPre           = Number(sf.stipendi);
  const patrimonioPre         = Number(sf.patrimonio);
  const giocatoriTesseratiPre = sf.giocatoriTesserati;

  if (costo > 0 && creditiPre < costo) {
    throw new Error(`Crediti insufficienti: servono ${costo.toFixed(2)} M, disponibili ${creditiPre.toFixed(2)} M.`);
  }

  await withMovimentoNotifiche(async () => {
    await prisma.$transaction(async (tx) => {
      await tx.contratto.update({
        where: { id: contrattoId },
        data:  { valido: false, destinazione: 'Svincolato' },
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
            contrattoId,
            anniRimanenti:   anniRim,
            stipendio,
            valoreGiocatore: valore,
            costoPenale:     costo,
          },
          adminId:       userId,
          checkCapienza: true,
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
          entitaId:  contrattoId,
          dettaglio: JSON.stringify({
            tipo:          'taglio',
            giocatoreId:   contratto.giocatoreId,
            giocatoreNome: contratto.giocatore.nome,
            fantaTeamId:   contratto.fantaTeamId,
            anniRimanenti: anniRim,
            costo,
            stipendio,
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

  return { giocatoreNome: contratto.giocatore.nome, costo };
}

// ── POST /fanta/contratti/:id/taglia ────────────────────────────────────────
async function tagliaGiocatore(req, res) {
  const contrattoId = parseInt(req.params.id, 10);
  if (isNaN(contrattoId)) {
    return res.redirect('/fanta/rose?error=' + encodeURIComponent('ID contratto non valido.'));
  }

  try {
    // Verifica appartenenza al team del presidente loggato
    const contratto = await prisma.contratto.findUnique({
      where:   { id: contrattoId },
      include: { fantaTeam: { include: { user: { select: { id: true } } } } },
    });

    if (!contratto || !contratto.valido) {
      return res.redirect('/fanta/rose?error=' + encodeURIComponent('Contratto non trovato o già non valido.'));
    }
    if (contratto.fantaTeam.user?.id !== req.user.id) {
      return res.redirect('/fanta/rose?error=' + encodeURIComponent('Non puoi tagliare giocatori di un altro team.'));
    }

    const { giocatoreNome, costo } = await _eseguiTaglioCore(contrattoId, req.user.id);

    // WhatsApp: notifica al gruppo + messaggio diretto al presidente
    try {
      const whatsapp = require('../services/whatsapp.service');
      const teamNome = contratto.fantaTeam?.nome || 'un team';
      const costoStr = costo > 0 ? ` (penale: ${costo.toFixed(2)} M)` : ' (nessuna penale)';
      whatsapp.sendToGroup(`✂️ TAGLIO! NOTIZIA BOMBA!\n*${teamNome}* taglia *${giocatoreNome}*${costoStr}!\nIl calciatore torna sul mercato 🔓`, 'gestione_rosa').catch(() => {});
      whatsapp.sendToUser(req.user.id, `Hai tagliato ${giocatoreNome}${costoStr}.`).catch(() => {});
    } catch { /* fire-and-forget */ }

    return res.redirect(
      `/fanta/rose/${contratto.fantaTeamId}?message=` +
      encodeURIComponent(
        `${giocatoreNome} tagliato con successo.` +
        (costo > 0 ? ` Penale pagata: ${costo.toFixed(2)} M.` : ' Nessuna penale.')
      ),
    );
  } catch (err) {
    console.error('tagliaGiocatore error:', err.message);
    return res.redirect(
      `/fanta/rose?error=` + encodeURIComponent('Errore durante il taglio: ' + err.message),
    );
  }
}

module.exports = { tagliaGiocatore, _eseguiTaglioCore };
