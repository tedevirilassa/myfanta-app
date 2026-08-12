// src/jobs/cron-prelazioni-decay.job.js
// Ogni giorno alle 01:00 (Europe/Rome): marca DECADUTA le prelazioni PENDING scadute.
// Stesso identico comportamento già presente in listPrelazioni (admin page),
// garantito anche senza che l'admin apra la pagina.
'use strict';

const cron   = require('node-cron');
const prisma = require('../lib/prisma');

async function _run() {
  try {
    const { count } = await prisma.prelazione.updateMany({
      where: { stato: 'PENDING', scadenzaAt: { lt: new Date() } },
      data:  { stato: 'DECADUTA' },
    });
    if (count > 0) console.log(`[prelazioni-decay] ${count} prelazion${count === 1 ? 'e' : 'i'} scadut${count === 1 ? 'a' : 'e'} → DECADUTA`);
  } catch (err) {
    console.error('[prelazioni-decay] Errore:', err.message);
  }
}

function schedulePrelazioniDecay() {
  const cronManager = require('../lib/cron-manager');
  cronManager.schedule('prelazioni-decay', '0 1 * * *', 'Decadenza Prelazioni', 'Marca DECADUTA le prelazioni scadute ogni giorno alle 01:00', _run);
  console.log('[prelazioni-decay] Job registrato (ogni giorno alle 01:00, Europe/Rome)');
}

module.exports = { schedulePrelazioniDecay };
