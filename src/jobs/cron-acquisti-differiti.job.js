// src/jobs/cron-acquisti-differiti.job.js
// Ogni giorno alle 05:30 (Europe/Rome): attiva gli acquisti d'asta fatti a MERCATO
// CHIUSO la cui decorrenza è stata raggiunta (apertura del mercato standard,
// Art. 20): taglio dichiarato, stipendio sul valore aggiornato, contratto e
// inserimento in rosa. Vedi acquisti-differiti.service.js.
'use strict';

const acquistiDifferiti = require('../services/acquisti-differiti.service');

async function _run() {
  try {
    const esiti = await acquistiDifferiti.attivaAcquistiDifferiti();
    if (esiti.length === 0) {
      console.log('[acquisti-differiti] nessuna decorrenza da attivare');
      return;
    }
    esiti.forEach(e => console.log(`[acquisti-differiti] proposta #${e.propostaId}: ${e.esito}${e.messaggio ? ' — ' + e.messaggio : ''}${e.stipendio ? ` (stipendio ${e.stipendio})` : ''}`));
  } catch (err) {
    console.error('[acquisti-differiti] Errore:', err.message);
  }
}

function scheduleAcquistiDifferiti() {
  const cronManager = require('../lib/cron-manager');
  cronManager.schedule(
    'acquisti-differiti',
    '30 5 * * *',
    'Attivazione acquisti a mercato chiuso',
    'Attiva alla decorrenza gli acquisti d\'asta fatti fuori dalle sessioni di mercato standard (Art. 20): taglio dichiarato, stipendio e inserimento in rosa',
    _run
  );
  console.log('[acquisti-differiti] Job registrato (ogni giorno alle 05:30, Europe/Rome)');
}

module.exports = { scheduleAcquistiDifferiti };
