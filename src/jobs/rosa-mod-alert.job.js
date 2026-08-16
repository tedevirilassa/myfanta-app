// src/jobs/rosa-mod-alert.job.js
// Job giornaliero: invia messaggio WhatsApp al gruppo P2P quando si apre
// il periodo di modifica rose (rosa_mod_inizio).
// Idempotenza: parametro DB `rosa_mod_alert_sent` = valore di rosa_mod_inizio.
'use strict';

const prisma           = require('../lib/prisma');
const parametriService = require('../services/parametri.service');

const PARAM_KEY = 'rosa_mod_alert_sent';

function _fmtDate(s) {
  if (!s) return '—';
  const [y, m, d] = String(s).split('-');
  return `${d}/${m}/${y}`;
}

async function _run(opts = {}) {
  const { force = false } = opts;
  try {
    const params       = await parametriService.getAll();
    const rosaModInizio = String(params.rosa_mod_inizio || '');
    const rosaModFine   = String(params.rosa_mod_fine   || '');

    if (!rosaModInizio || rosaModInizio === 'undefined') {
      console.log('[rosa-mod-alert] Parametro rosa_mod_inizio non configurato. Skip.');
      return;
    }

    const ultimoInvio = await prisma.parametro.findUnique({ where: { chiave: PARAM_KEY } });
    if (ultimoInvio?.valore === rosaModInizio) {
      console.log('[rosa-mod-alert] Messaggio già inviato per', rosaModInizio, '— Skip.');
      return;
    }

    if (!force) {
      const todayRome = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());
      if (todayRome !== rosaModInizio) {
        console.log('[rosa-mod-alert] Oggi non è il giorno di apertura rosa. Skip.');
        return;
      }
    }

    const scadenza = rosaModFine ? `\n⏰ Scadenza: *${_fmtDate(rosaModFine)}*` : '';
    const msg =
      `🌿 *PERIODO MODIFICA ROSE — APERTO!*\n\n` +
      `Da oggi è possibile modificare la propria rosa per adattarla alla stagione.${scadenza}\n\n` +
      `Accedete all'app e cliccate su *"Gestione Rosa"* per effettuare le modifiche prima della scadenza.`;

    const whatsapp = require('../services/whatsapp.service');
    await whatsapp.sendToGroup(msg, 'acquisto_p2p');

    await prisma.parametro.upsert({
      where:  { chiave: PARAM_KEY },
      update: { valore: rosaModInizio },
      create: {
        chiave:      PARAM_KEY,
        valore:      rosaModInizio,
        descrizione: 'Data apertura finestra per cui è stato inviato il messaggio WA modifica rose',
      },
    });
    parametriService.invalidateCache();

    console.log('[rosa-mod-alert] Messaggio WA inviato per apertura rose', rosaModInizio);
  } catch (err) {
    console.error('[rosa-mod-alert] Errore:', err.message);
  }
}

/**
 * Registra il cron job giornaliero (09:00, Europe/Rome).
 * Da chiamare una sola volta da server.js dopo cron-manager.init().
 */
function scheduleRosaModAlert() {
  const cronManager = require('../lib/cron-manager');
  cronManager.schedule(
    'rosa-mod-alert',
    '0 9 * * *',
    'Alert Modifica Rose',
    'WA al gruppo P2P il giorno di apertura del periodo modifica rose (09:00)',
    _run,
  );
  console.log('[rosa-mod-alert] Job registrato (ogni giorno alle 09:00, Europe/Rome)');
}

/**
 * Trigger manuale: invia il messaggio ignorando il controllo data.
 * Usato dall'endpoint admin POST /admin/whatsapp/rosa-mod-alert.
 */
async function triggerRosaModAlert() {
  await _run({ force: true });
}

module.exports = { scheduleRosaModAlert, triggerRosaModAlert };
