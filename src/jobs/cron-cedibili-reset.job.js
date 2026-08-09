// src/jobs/cron-cedibili-reset.job.js
// Il 1° di ogni mese pari (Feb, Apr, Giu, Ago, Ott, Dic) alle 00:00 resetta
// tutti i flag cedibile=true → false su tutta la lega.
'use strict';

const cron   = require('node-cron');
const prisma = require('../lib/prisma');

async function _run() {
  try {
    const { count } = await prisma.rosaGiocatore.updateMany({
      where: { cedibile: true },
      data:  { cedibile: false },
    });
    if (count > 0) console.log(`[cedibili-reset] ${count} giocator${count === 1 ? 'e rimosso' : 'i rimossi'} dalla lista cedibili (reset bimestrale)`);
  } catch (err) {
    console.error('[cedibili-reset] Errore:', err.message);
  }
}

function scheduleCedibiliReset() {
  // 0 0 1 */2 * = mezzanotte del 1° di ogni mese pari
  cron.schedule('0 0 1 */2 *', _run, { timezone: 'Europe/Rome' });
  console.log('[cedibili-reset] Job registrato (1° di ogni mese pari alle 00:00, Europe/Rome)');
}

module.exports = { scheduleCedibiliReset };
