// src/controllers/contratti.controller.js
'use strict';

const prisma                     = require('../lib/prisma');
const { eseguiTaglioCore: _eseguiTaglioCore } = require('../services/taglio.service');

// ── Logica atomica di taglio ─────────────────────────────────────────────────
// L'implementazione vive in `src/services/taglio.service.js` perché è condivisa con
// l'attivazione degli acquisti a mercato chiuso (`acquisti-differiti.service.js`).
// REGOLA DI LEGA della penale: `utils/contractUtils.calcolaPenaleTaglio`
//   (1 anno residuo → nessuna penale; 2+ anni → 1 annualità di stipendio per anno
//    oltre il primo). Lo stipendio non viene mai rimborsato.
// `_eseguiTaglioCore(contrattoId, userId, opts)` = `eseguiTaglioCore` del service
// (retro-compatibilità: gli importatori storici la trovano ancora qui).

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
