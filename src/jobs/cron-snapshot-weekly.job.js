// src/jobs/cron-snapshot-weekly.job.js
// Ogni domenica alle 23:00 (Europe/Rome): crea uno snapshot finanziario settimanale.
// Idempotenza: parametro DB `snapshot_weekly_ultima_data` = YYYY-MM-DD.
'use strict';

const cron             = require('node-cron');
const prisma           = require('../lib/prisma');
const parametriService = require('../services/parametri.service');
const snapshotSvc      = require('../services/snapshot-finanze.service');

const PARAM_KEY = 'snapshot_weekly_ultima_data';

async function _run() {
  try {
    const now      = new Date();
    const todayKey = now.toISOString().slice(0, 10);

    const ultimo = await prisma.parametro.findUnique({ where: { chiave: PARAM_KEY } });
    if (ultimo?.valore === todayKey) return;

    const params   = await parametriService.getAll();
    const stagione = params.stagione_corrente || String(now.getFullYear());

    await snapshotSvc.creaSnapshot({
      stagione,
      trigger: 'settimanale',
      label:   `Snapshot settimanale — ${todayKey}`,
    });

    await prisma.parametro.upsert({
      where:  { chiave: PARAM_KEY },
      update: { valore: todayKey },
      create: { chiave: PARAM_KEY, valore: todayKey, descrizione: 'Data ultimo snapshot settimanale automatico' },
    });
    parametriService.invalidateCache();

    console.log(`[snapshot-weekly] Snapshot settimanale creato — ${todayKey}`);
  } catch (err) {
    console.error('[snapshot-weekly] Errore:', err.message);
  }
}

function scheduleSnapshotWeekly() {
  const cronManager = require('../lib/cron-manager');
  cronManager.schedule('snapshot-weekly', '0 23 * * 0', 'Snapshot Finanziario Settimanale', 'Fotografia patrimonio team ogni domenica alle 23:00', _run);
  console.log('[snapshot-weekly] Job registrato (domenica 23:00, Europe/Rome)');
}

module.exports = { scheduleSnapshotWeekly };
