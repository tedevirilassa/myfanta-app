// src/jobs/cron-sostituzioni-scadenza.job.js
// Ogni giorno alle 00:30 (Europe/Rome): chiude la finestra di 7 giorni delle
// "sostituzioni obbligatorie" dopo uno svincolo di un giocatore inattivo.
//
// Comportamento (vedi sostituzione-svincolato.service.js → processaSostituzioniScadute):
//   - Se esiste un sostituto idoneo (FuoriRosa/U21 stesso reparto, slot liberi)
//     → promuove automaticamente il PRIMO e risolve (RESOLVED), con WhatsApp
//     al gruppo acquisto P2P.
//   - Se non ci sono sostituti idonei e il reparto è ancora sotto il minimo
//     (il presidente non ha comprato) → stato ESCALATED + WhatsApp al GRUPPO
//     DI DEFAULT: serve assegnare un giocatore d'ufficio.
//   - Se il reparto ha di nuovo il minimo (ha comprato) → risolve senza sostituto.
'use strict';

const sostituzioneService = require('../services/sostituzione-svincolato.service');

async function _run() {
  try {
    await sostituzioneService.processaSostituzioniScadute();
  } catch (err) {
    console.error('[sostituzioni-scadenza] Errore:', err.message);
  }
}

function scheduleSostituzioniScadenza() {
  const cronManager = require('../lib/cron-manager');
  cronManager.schedule(
    'sostituzioni-scadenza',
    '30 0 * * *',
    'Scadenza Sostituzioni Svincolati',
    'Chiude la finestra di 7 giorni delle sostituzioni obbligatorie dopo svincolo (auto-promozione o segnalazione assegnazione d\'ufficio) ogni giorno alle 00:30',
    _run
  );
  console.log('[sostituzioni-scadenza] Job registrato (ogni giorno alle 00:30, Europe/Rome)');
}

module.exports = { scheduleSostituzioniScadenza };
