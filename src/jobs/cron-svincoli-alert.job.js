// src/jobs/cron-svincoli-alert.job.js
// Ogni mercoledì alle 10:00 (Europe/Rome): controlla contratti validi su giocatori
// diventati inattivi. Se ne trova, notifica gli admin via banner.
// NON esegue rimborsi — quelli restano manuali da /admin/svincoli-inattivi.
'use strict';

const cron             = require('node-cron');
const prisma           = require('../lib/prisma');
const { createNotificaBanner } = require('../services/notifiche.service');

async function _run() {
  try {
    const contratti = await prisma.contratto.findMany({
      where: {
        valido: true,
        giocatore: { active: false },
      },
      select: {
        id:         true,
        giocatore:  { select: { nome: true } },
        fantaTeam:  { select: { nome: true } },
      },
    });

    if (contratti.length === 0) return;

    const admins = await prisma.user.findMany({
      where:  { role: 'ADMIN', isActive: true },
      select: { id: true },
    });

    const msg = `⚠️ ${contratti.length} contratt${contratti.length === 1 ? 'o' : 'i'} attiv${contratti.length === 1 ? 'o' : 'i'} su giocatori inattivi da svincolare → /admin/svincoli-inattivi`;
    for (const admin of admins) {
      await createNotificaBanner(admin.id, msg, '/admin/svincoli-inattivi');
    }
    console.log(`[svincoli-alert] Notificati ${admins.length} admin — ${contratti.length} svincoli pendenti`);
  } catch (err) {
    console.error('[svincoli-alert] Errore:', err.message);
  }
}

function scheduleSvincoliAlert() {
  const cronManager = require('../lib/cron-manager');
  cronManager.schedule('svincoli-alert', '0 10 * * 3', 'Alert Svincoli Inattivi', 'Notifica admin giocatori inattivi da svincolare ogni mercoledì alle 10:00', _run);
  console.log('[svincoli-alert] Job registrato (mercoledì 10:00, Europe/Rome)');
}

module.exports = { scheduleSvincoliAlert };
