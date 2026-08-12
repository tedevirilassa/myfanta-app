// src/jobs/snapshot-assenza-nomination.job.js
// Ogni giorno alle 09:00 (Europe/Rome) controlla se non ci sono state nomination
// nelle ultime 2 settimane. Se vero, crea uno SnapshotFinanziario automatico.
//
// Idempotenza: parametro DB `snapshot_assenza_nom_ultima_data` = YYYY-MM-DD.
// Non crea più di uno snapshot per giorno di esecuzione.
'use strict';

const cron             = require('node-cron');
const prisma           = require('../lib/prisma');
const parametriService = require('../services/parametri.service');
const snapshotSvc      = require('../services/snapshot-finanze.service');

const PARAM_KEY         = 'snapshot_assenza_nom_ultima_data';
const SOGLIA_GIORNI     = 14;

async function _run() {
  try {
    const now     = new Date();
    const todayKey = now.toISOString().slice(0, 10); // YYYY-MM-DD

    // Idempotenza: già eseguito oggi?
    const ultimo = await prisma.parametro.findUnique({ where: { chiave: PARAM_KEY } });
    if (ultimo?.valore === todayKey) return;

    // Ultima nomination creata (qualsiasi stato)
    const ultimaNom = await prisma.nomination.findFirst({
      orderBy: { createdAt: 'desc' },
      select:  { createdAt: true },
    });

    const sogliaMs = SOGLIA_GIORNI * 24 * 60 * 60 * 1000;
    const assenza  = !ultimaNom || (now - new Date(ultimaNom.createdAt)) >= sogliaMs;

    if (!assenza) return;

    const params   = await parametriService.getAll();
    const stagione = params.stagione_corrente || String(now.getFullYear());

    await snapshotSvc.creaSnapshot({
      stagione,
      trigger: 'assenza_nominazioni',
      label:   `Assenza nomination (>${SOGLIA_GIORNI}gg) — ${todayKey}`,
    });

    await prisma.parametro.upsert({
      where:  { chiave: PARAM_KEY },
      update: { valore: todayKey },
      create: { chiave: PARAM_KEY, valore: todayKey, descrizione: 'Data ultimo snapshot per assenza nomination' },
    });
    parametriService.invalidateCache();

    console.log(`[snapshot-assenza-nom] Snapshot creato — nessuna nomination negli ultimi ${SOGLIA_GIORNI} giorni.`);
  } catch (err) {
    console.error('[snapshot-assenza-nom] Errore:', err.message);
  }
}

function scheduleSnapshotAssenzaNomination() {
  const cronManager = require('../lib/cron-manager');
  cronManager.schedule('snapshot-assenza-nomination', '0 9 * * *', 'Snapshot Assenza Nomination', 'Snapshot automatico se nessuna nomination nelle ultime 2 settimane (09:00)', _run);
  console.log('[snapshot-assenza-nom] Job registrato (ogni giorno alle 09:00, Europe/Rome)');
}

module.exports = { scheduleSnapshotAssenzaNomination };
