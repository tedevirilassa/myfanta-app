// src/jobs/chiusura-offerte.job.js
// Invia un'email a tutti i presidenti 1 minuto dopo la chiusura della
// finestra offerte (offertaGiorno alle oraChiusura:01).
// Avvisa che le offerte sono chiuse e invita a rivelare la password
// per decifrare le buste.
//
// Idempotenza: parametro DB `chiusura_offerte_ultimo_invio` = ISO date
// dell'asta processata. Non invia una seconda volta per la stessa asta.
//
// Se l'asta non ha nessuna nomination non invia nulla (né email né WhatsApp):
// non c'è niente da chiudere e niente da rivelare.
'use strict';

const cron            = require('node-cron');
const prisma          = require('../lib/prisma');
const parametriService = require('../services/parametri.service');
const { sendNotifEmailToMany } = require('../services/email.service');
const { parseOverrideDates } = require('../utils/nomination');

const PARAM_KEY  = 'chiusura_offerte_ultimo_invio';
const GIORNI_IT  = ['domenica', 'lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato'];
const SITE_URL   = () => (process.env.APP_URL || 'https://legamanageriale.it').replace(/\/$/, '');

async function _run() {
  try {
    const params = await parametriService.getCalendarioNomination();
    const { astaGiorno, oraChiusura, dateOverride } = params;

    const now  = new Date();
    const day  = now.getDay();
    const hour = now.getHours();
    const min  = now.getMinutes();

    // Data dell'asta di riferimento (il giorno prima = astaGiorno)
    const asta = new Date(now);
    asta.setDate(asta.getDate() - 1);
    const auctionKey = new Date(Date.UTC(asta.getFullYear(), asta.getMonth(), asta.getDate()))
      .toISOString().split('T')[0];

    // Con date override: l'asta di riferimento (ieri) deve essere una delle date selezionate.
    // Altrimenti: oggi deve essere il giorno dopo astaGiorno (offertaGiorno).
    let isChiusura;
    if (dateOverride) {
      const dateSet = new Set(parseOverrideDates(dateOverride).map(d => d.toISOString().slice(0, 10)));
      isChiusura = dateSet.has(auctionKey) && hour === oraChiusura && min === 1;
    } else {
      const offertaGiorno = (astaGiorno + 1) % 7;
      isChiusura = day === offertaGiorno && hour === oraChiusura && min === 1;
    }
    if (!isChiusura) return;

    // Idempotenza
    const ultimoInvio = await prisma.parametro.findUnique({ where: { chiave: PARAM_KEY } });
    if (ultimoInvio?.valore === auctionKey) {
      console.log('[chiusura-offerte] Email già inviata per', auctionKey);
      return;
    }

    // Conta quanti presidenti hanno inviato offerte
    const auctionDate = new Date(auctionKey + 'T12:00:00.000Z');
    const conOfferta = await prisma.offertaAsta.findMany({
      where:  { auctionDate },
      select: { userId: true },
      distinct: ['userId'],
    });
    const numConOfferta = conOfferta.length;

    // Conta i giocatori in asta (nomination PENDING)
    const numNom = await prisma.nomination.count({
      where: { auctionDate, status: { not: 'CANCELLED' } },
    });

    // Nessuna nomination per questa asta: niente da chiudere, nessuna notifica
    if (numNom === 0) {
      await prisma.parametro.upsert({
        where:  { chiave: PARAM_KEY },
        update: { valore: auctionKey },
        create: { chiave: PARAM_KEY, valore: auctionKey, descrizione: 'Data ultima asta per cui è stata inviata la notifica chiusura offerte' },
      }).catch(() => {});
      parametriService.invalidateCache();
      console.log(`[chiusura-offerte] Nessuna nomination per l'asta ${auctionKey}: nessuna notifica inviata`);
      return;
    }

    const scadenzaRivelazioneGiorno = dateOverride ? GIORNI_IT[day] : GIORNI_IT[(astaGiorno + 1) % 7];
    const scadenzaStr = `${scadenzaRivelazioneGiorno} alle ore ${String(oraChiusura).padStart(2,'0')}:00`;

    const htmlContent = `
      <p>
        Le offerte per l'asta di questa settimana sono <strong>chiuse</strong>.
      </p>
      <p>
        📊 <strong>${numNom}</strong> giocator${numNom === 1 ? 'e' : 'i'} in asta ·
        <strong>${numConOfferta}</strong> president${numConOfferta === 1 ? 'e ha' : 'i hanno'} inviato le proprie buste.
      </p>
      <p style="background:#fef9c3;border-left:4px solid #d97706;padding:12px 16px;border-radius:4px;margin:20px 0;">
        🔐 <strong>Azione richiesta:</strong> vai alla pagina <em>Le Nomination</em> e inserisci
        la tua password per <strong>decifrare e rivelare le offerte</strong>.
      </p>
      <p>
        <a href="${SITE_URL()}/fanta/nominations"
           style="display:inline-block;padding:11px 24px;background:#1a3a2a;color:#fff;
                  border-radius:8px;text-decoration:none;font-weight:700;">
          🎯 Vai a Le Nomination &amp; Offerte
        </a>
      </p>
    `;

    const subject = `🔐 Offerte chiuse — rivela la tua password per scoprire i risultati`;

    const tuttiPresidenti = await prisma.user.findMany({
      where:  { isActive: true, fantaTeam: { isNot: null } },
      select: { id: true },
    });
    const ids = tuttiPresidenti.map(u => u.id);
    await sendNotifEmailToMany(ids, subject, htmlContent);

    require('../services/whatsapp.service')
      .sendToGroup(`� OFFERTE CHIUSE! *${numConOfferta}/${tuttiPresidenti.length}* presidenti hanno giocato le proprie carte.\nÈ il momento della verità — rivelate la password per scoprire chi ha osato di più! 🔓🔥`, 'fine_offerte')
      .catch(() => {});

    // Salva idempotenza
    await prisma.parametro.upsert({
      where:  { chiave: PARAM_KEY },
      update: { valore: auctionKey },
      create: { chiave: PARAM_KEY, valore: auctionKey, descrizione: 'Data ultima asta per cui è stata inviata la notifica chiusura offerte' },
    }).catch(() => {});
    parametriService.invalidateCache();

    console.log(`[chiusura-offerte] Email inviata per asta ${auctionKey} (${numNom} nom, ${numConOfferta} con offerta)`);

  } catch (err) {
    console.error('[chiusura-offerte] Errore:', err.message);
  }
}

function scheduleChiusuraOfferte() {
  const cronManager = require('../lib/cron-manager');
  cronManager.schedule('chiusura-offerte', '* * * * *', 'Chiusura Offerte', 'Email automatica 1 min dopo la chiusura delle offerte P2P', _run);
  console.log('[chiusura-offerte] Job registrato (ogni minuto, Europe/Rome)');
}

module.exports = { scheduleChiusuraOfferte };
