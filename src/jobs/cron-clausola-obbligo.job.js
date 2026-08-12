// src/jobs/cron-clausola-obbligo.job.js
// Ogni giorno alle 08:00: esegue automaticamente i contratti con ObbligoRicompra
// la cui scadenzaClausola è passata senza che la clausola fosse esercitata.
'use strict';

const cron   = require('node-cron');
const prisma = require('../lib/prisma');

async function _run() {
  try {
    const ora = new Date();
    const scaduti = await prisma.contratto.findMany({
      where: {
        clausola:        'ObbligoRicompra',
        valido:          true,
        scadenzaClausola: { lte: ora },
      },
      include: { giocatore: true, fantaTeam: true },
    });

    if (scaduti.length === 0) return;

    console.log(`[cron-clausola-obbligo] ${scaduti.length} obbligo/i ricompra scadut${scaduti.length === 1 ? 'o' : 'i'} — esecuzione automatica.`);

    // Trova l'admin di sistema
    const admin = await prisma.user.findFirst({
      where:  { role: { in: ['ADMIN', 'POWER_USER'] } },
      select: { id: true },
    });
    if (!admin) {
      console.error('[cron-clausola-obbligo] Nessun admin trovato — impossibile procedere.');
      return;
    }

    const { _eseguiRicompra } = require('../controllers/mercato.controller');

    for (const c of scaduti) {
      try {
        await _eseguiRicompra(
          c.id,
          { anniContratto: 1, categoriaProposta: 'InRosa' },
          admin.id
        );
        console.log(`[cron-clausola-obbligo] Ricompra eseguita: ${c.giocatore.nome} (contratto #${c.id})`);
      } catch (err) {
        console.error(`[cron-clausola-obbligo] Errore su contratto #${c.id} (${c.giocatore.nome}): ${err.message}`);
        // Notifica admin dell'errore via banner
        try {
          const { createNotificaBanner } = require('../services/notifiche.service');
          await createNotificaBanner(
            admin.id,
            `⚠️ Obbligo ricompra NON eseguito automaticamente per ${c.giocatore.nome} (contratto #${c.id}): ${err.message}`,
            '/admin/contratti/riepilogo'
          );
        } catch (_) { /* silent */ }
      }
    }
  } catch (err) {
    console.error('[cron-clausola-obbligo] Errore generale:', err.message);
  }
}

function scheduleCronClausolaObbligo() {
  const cronManager = require('../lib/cron-manager');
  cronManager.schedule('clausola-obbligo', '0 8 * * *', 'Clausola Obbligo Ricompra', 'Esegue automaticamente i contratti ObbligoRicompra scaduti ogni giorno alle 08:00', _run);
  console.log('[cron-clausola-obbligo] Job registrato (ogni giorno alle 08:00, Europe/Rome)');
}

module.exports = { scheduleCronClausolaObbligo, _runClausolaObbligo: _run };
