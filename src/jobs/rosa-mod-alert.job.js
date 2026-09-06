// src/jobs/rosa-mod-alert.job.js
// Job giornaliero: quando si apre il periodo di modifica rose invia:
//   1. un messaggio WhatsApp al gruppo P2P (stesso gruppo del mercato P2P)
//   2. banner/email a ciascun presidente secondo le sue preferenze (tipo
//      `modifica_rosa`), con link alla pagina /fanta/modifica-rosa.
//
// La finestra può aprirsi in due modi (vedi services/modifica-rosa-window.service):
//   - AUTO: dopo la giornata di campionato parametrizzata (default 10ª) letta dal
//     calendario reale in `botteghino_calendario` (competizione 'Campionato');
//   - MANUALE: override con le date `rosa_mod_inizio` / `rosa_mod_fine`.
//
// Idempotenza: parametro DB `rosa_mod_alert_sent` = signature della finestra
// per cui è già stato inviato il messaggio. Al primo rilevamento di una nuova
// finestra aperta vengono azzerati i lock `rosa_mod_salvata_*` (nuova finestra =
// nuova possibilità di modifica per tutti i presidenti).
'use strict';

const prisma           = require('../lib/prisma');
const parametriService = require('../services/parametri.service');

const PARAM_KEY = 'rosa_mod_alert_sent';
const TIPO_NOTIF = 'modifica_rosa';

function _baseUrl() {
  return process.env.FRONTEND_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
}

/** Costruisce il messaggio WhatsApp di apertura (modalità auto o manuale). */
function _waMessage(finestra) {
  const scadenza = (finestra.scadenzaFormattata && finestra.scadenzaFormattata !== '—')
    ? `\n⏰ Scadenza: *${finestra.scadenzaFormattata}*`
    : '';
  if (finestra.mode === 'auto' && finestra.giornata) {
    return (
      `🌿 *MODIFICA ROSA — APERTA!*\n\n` +
      `La *${finestra.giornata}ª giornata* di campionato è terminata: da oggi puoi ` +
      `spostare un giocatore da *FuoriRosa* o *U21* in rosa.${scadenza}\n\n` +
      `Accedete all'app e cliccate su *"Modifica Rosa"* per effettuare le modifiche prima della scadenza.`
    );
  }
  return (
    `🌿 *PERIODO MODIFICA ROSE — APERTO!*\n\n` +
    `Da oggi è possibile modificare la propria rosa per adattarla alla stagione.${scadenza}\n\n` +
    `Accedete all'app e cliccate su *"Modifica Rosa"* per effettuare le modifiche prima della scadenza.`
  );
}

/**
 * Banner + email a tutti i presidenti attivi con team, secondo le loro
 * preferenze (canale scelto per il tipo `modifica_rosa`). Non lancia errori.
 */
async function _notificaPresidenti(finestra) {
  const { createNotificaBanner } = require('../services/notifiche.service');
  const { sendNotifEmail }       = require('../services/email.service');

  const href = '/fanta/modifica-rosa';
  const url  = _baseUrl() + href;
  const scad = (finestra.scadenzaFormattata && finestra.scadenzaFormattata !== '—')
    ? finestra.scadenzaFormattata
    : 'a breve';
  const giorni = finestra.giorniRimasti != null
    ? ` Hai *${finestra.giorniRimasti}* giorno${finestra.giorniRimasti === 1 ? '' : 'i'} di tempo.`
    : '';
  const contesto = (finestra.mode === 'auto' && finestra.giornata)
    ? ` dopo la *${finestra.giornata}ª giornata* di campionato`
    : '';

  const testoBanner = `🌿 Il periodo di Modifica Rosa è APERTO${contesto}! Sposta un giocatore da FuoriRosa o U21 in rosa entro il ${scad}.${giorni}`;
  const subject = `🌿 Periodo Modifica Rosa aperto — scade il ${scad}`;
  const htmlEmail = `
    <p>Il periodo di <strong>Modifica Rosa</strong> è <strong>aperto</strong>${contesto}.</p>
    <p>Puoi <strong>spostare un giocatore da Fuori Rosa o U21 in rosa</strong>, riordinando la tua squadra come preferisci.</p>
    <p style="color:#b45309;">⏰ Hai tempo fino a <strong>${scad}</strong>.${giorni}</p>
    <p style="margin-top:16px;">
      <a href="${url}" style="display:inline-block;padding:10px 18px;background:#166534;color:#fff;text-decoration:none;border-radius:6px;font-weight:700;">
        🔀 Vai alla pagina "Modifica Rosa"
      </a>
    </p>`;

  const users = await prisma.user.findMany({
    where:   { isActive: true, fantaTeam: { isNot: null } },
    select:  { id: true },
  });

  await Promise.allSettled(users.map((u) => Promise.allSettled([
    createNotificaBanner(u.id, testoBanner, href, TIPO_NOTIF),
    sendNotifEmail(u.id, subject, htmlEmail, TIPO_NOTIF),
  ])));
  return users.length;
}

async function _run(opts = {}) {
  const { force = false } = opts;
  try {
    const winSvc = require('../services/modifica-rosa-window.service');
    const finestra = await winSvc.getFinestra();

    if (!finestra || finestra.mode === 'off') {
      console.log('[rosa-mod-alert] Nessuna finestra modifica rose configurata. Skip.');
      return;
    }

    const ultimoInvio = await prisma.parametro.findUnique({
      where:  { chiave: PARAM_KEY },
      select: { valore: true },
    });
    const giaInviato = !!ultimoInvio && ultimoInvio.valore === finestra.signature;

    if (giaInviato) {
      console.log('[rosa-mod-alert] Messaggio già inviato per', finestra.signature, '— Skip.');
      return;
    }
    // In esecuzione normale (cron/catch-up) si invia SOLO quando la finestra è
    // effettivamente aperta. `force` (bottone admin) permette un test anche con
    // la finestra non ancora attiva, ma in quel caso NON registra la signature
    // (così l'apertura vera verrà comunque annunciata dal cron).
    if (!force && !finestra.attiva) {
      console.log('[rosa-mod-alert] Finestra non ancora aperta (o già scaduta). Skip.');
      return;
    }

    // Nuova finestra aperta rilevata per la prima volta → azzera i lock:
    // ogni finestra nuova dà a tutti i presidenti una nuova possibilità.
    if (finestra.attiva && !giaInviato) {
      await winSvc.resetAllLocks();
    }

    // 1) WhatsApp al gruppo P2P (stesso gruppo del mercato P2P)
    const whatsapp = require('../services/whatsapp.service');
    await whatsapp.sendToGroup(_waMessage(finestra), 'acquisto_p2p')
      .catch((err) => console.error('[rosa-mod-alert] wa error:', err?.message));

    // 2) Banner/email individuali secondo le preferenze dei presidenti
    const destinatari = await _notificaPresidenti(finestra);

    // Registra l'invio SOLO se la finestra è realmente aperta (in un test
    // forzato con finestra futura la signature non va memorizzata).
    if (finestra.attiva) {
      await prisma.parametro.upsert({
        where:  { chiave: PARAM_KEY },
        update: { valore: finestra.signature },
        create: {
          chiave:      PARAM_KEY,
          valore:      finestra.signature,
          descrizione: 'Signature finestra modifica rose per cui è stato inviato il messaggio WA/banner/email',
        },
      });
      parametriService.invalidateCache();
      winSvc.invalidateCache();
    }

    console.log(`[rosa-mod-alert] Apertura modifica rose annunciata (${finestra.signature}) — presidenti notificati: ${destinatari}`);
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
    'All\'apertura del periodo modifica rose: WA al gruppo P2P + banner/email ai presidenti (09:00)',
    _run,
  );
  console.log('[rosa-mod-alert] Job registrato (ogni giorno alle 09:00, Europe/Rome)');
}

/**
 * Trigger manuale: invia il messaggio anche se la finestra non è ancora attiva
 * (test admin). Se la finestra non è aperta il messaggio NON viene registrato,
 * così l'apertura reale verrà comunque annunciata dal cron.
 * Usato dall'endpoint admin POST /admin/whatsapp/rosa-mod-alert.
 */
async function triggerRosaModAlert() {
  await _run({ force: true });
}

/**
 * Catch-up all'avvio (senza force): annuncia l'apertura SOLO se la finestra è
 * già attiva e non è ancora stato inviato il messaggio per quella signature
 * (es. server spento nel giorno di apertura).
 */
async function runCatchUpRosaModAlert() {
  await _run({ force: false });
}

module.exports = { scheduleRosaModAlert, triggerRosaModAlert, runCatchUpRosaModAlert };
