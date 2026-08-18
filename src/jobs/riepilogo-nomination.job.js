// src/jobs/riepilogo-nomination.job.js
// Invia un'email riepilogativa a tutti i presidenti 1 minuto dopo la chiusura
// delle nomination (astaGiorno alle oraChiusura:01).
// Email: lista giocatori nominati (ruolo, età, quotazione TM) + reminder offerta.
//
// Idempotenza: parametro DB `riepilogo_nomination_ultimo_invio` = ISO date
// dell'asta processata. Non invia una seconda volta per la stessa asta.
'use strict';

const cron            = require('node-cron');
const prisma          = require('../lib/prisma');
const parametriService = require('../services/parametri.service');
const { sendNotifEmailToMany } = require('../services/email.service');
const { parseOverrideDates, isOfferWindowOpen, getAuctionDayForOffers, getOffersDeadline } = require('../utils/nomination');

const PARAM_KEY = 'riepilogo_nomination_ultimo_invio';

// URL pubblica dell'app — sempre usare APP_URL in .env
function _appUrl() {
  return (process.env.APP_URL || 'https://legamanageriale.it').replace(/\/$/, '');
}

// Nomi italiani dei giorni della settimana (0=dom)
const GIORNI_IT = ['domenica', 'lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato'];

async function _run() {
  try {
    const params = await parametriService.getCalendarioNomination();
    const { astaGiorno, oraChiusura, dateOverride } = params;

    const now  = new Date();
    const day  = now.getDay();
    const hour = now.getHours();
    const min  = now.getMinutes();
    const todayISO = now.toISOString().split('T')[0];

    // Con date override controlla se oggi è una delle date d'asta selezionate,
    // altrimenti usa il giorno della settimana (astaGiorno)
    let isAstaDay;
    if (dateOverride) {
      const dateSet = new Set(parseOverrideDates(dateOverride).map(d => d.toISOString().slice(0, 10)));
      isAstaDay = dateSet.has(todayISO) && hour === oraChiusura && min === 1;
    } else {
      isAstaDay = day === astaGiorno && hour === oraChiusura && min === 1;
    }

    // Determina l'asta da riepilogare:
    // 1) normale: oggi è il giorno d'asta alle 23:01 (chiusura nomination)
    // 2) catch-up: siamo nella fase offerte e il riepilogo per l'asta in corso
    //    non è ancora stato inviato (es. server giù, job non ancora attivo, ecc.).
    let auctionDate = null;
    if (isAstaDay) {
      auctionDate = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0, 0));
    } else if (isOfferWindowOpen(now, astaGiorno, oraChiusura, dateOverride)) {
      auctionDate = getAuctionDayForOffers(now, astaGiorno, oraChiusura, dateOverride);
    }
    if (!auctionDate) return;

    const auctionKey = auctionDate.toISOString().split('T')[0]; // YYYY-MM-DD

    // Idempotenza: non inviare se già processato per questa asta
    const ultimoInvio = await prisma.parametro.findUnique({ where: { chiave: PARAM_KEY } });
    if (ultimoInvio?.valore === auctionKey) {
      console.log('[riepilogo-nom] Email già inviata per', auctionKey);
      return;
    }

    // Carica le nomination PENDING per questa asta (escludi CANCELLED)
    const nominations = await prisma.nomination.findMany({
      where:   { auctionDate, status: { not: 'CANCELLED' } },
      include: {
        giocatore: {
          select: {
            id: true, nome: true, ruolo: true, ruoloEsteso: true,
            squadra: true, eta: true,
            quotazioni: { orderBy: { createdAt: 'desc' }, take: 1, select: { valore: true } },
          },
        },
        user: { select: { nickname: true, email: true, fantaTeam: { select: { nome: true } } } },
      },
      orderBy: [{ giocatore: { ruolo: 'asc' } }, { giocatore: { nome: 'asc' } }],
    });

    if (!nominations.length) {
      console.log('[riepilogo-nom] Nessuna nomination per', auctionKey, '— email non inviata');
      await _saveIdempotenza(auctionKey);
      return;
    }

    // REGOLA FISSA: il termine delle offerte è SEMPRE 24h dopo il termine delle
    // nomination, cioè auctionDate+1 alle oraChiusura. Si calcola dall'auctionDate
    // (non da `now`) così vale sia alla chiusura normale sia nel catch-up in fase
    // offerte (es. asta lun 23:00 → offerte entro mar 23:00, anche se la mail
    // parte il martedì).
    const deadlineOff = getOffersDeadline(auctionDate, oraChiusura);
    const scadenzaOfferte = `${GIORNI_IT[deadlineOff.getDay()]} alle ore ${String(oraChiusura).padStart(2, '0')}:00`;

    // Costruisce la tabella HTML
    const righeTabella = nominations.map(n => {
      const g    = n.giocatore;
      const quot = g.quotazioni[0]?.valore != null ? `€ ${Number(g.quotazioni[0].valore).toFixed(2)} M` : '—';
      const eta  = g.eta != null ? g.eta : '—';
      const nomTag = n.user?.nickname || n.user?.email?.split('@')[0] || '?';
      return `
        <tr>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;font-weight:600;">${g.nome}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${g.ruoloEsteso || g.ruolo}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:center;">${g.ruolo}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${g.squadra || '—'}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:center;">${eta}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:right;font-variant-numeric:tabular-nums;">${quot}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;color:#6b7280;font-size:.85em;">${nomTag}</td>
        </tr>`;
    }).join('');

    const appUrl = _appUrl();

    const htmlContent = `
      <p>Le nomination per l'asta di questa settimana sono chiuse.</p>
      <p>Di seguito la lista dei <strong>${nominations.length} giocatori</strong> in asta:</p>

      <table style="width:100%;border-collapse:collapse;font-size:.9rem;margin:16px 0;">
        <thead>
          <tr style="background:#1a3a2a;color:#fff;">
            <th style="padding:9px 12px;text-align:left;">Giocatore</th>
            <th style="padding:9px 12px;text-align:left;">Ruolo Esteso</th>
            <th style="padding:9px 12px;text-align:center;">R</th>
            <th style="padding:9px 12px;text-align:left;">Squadra</th>
            <th style="padding:9px 12px;text-align:center;">Età</th>
            <th style="padding:9px 12px;text-align:right;">Quot. TM</th>
            <th style="padding:9px 12px;text-align:left;">Nominato da</th>
          </tr>
        </thead>
        <tbody>${righeTabella}</tbody>
      </table>

      <p style="background:#fef9c3;border-left:4px solid #d97706;padding:12px 16px;border-radius:4px;margin:20px 0;">
        ⏰ <strong>Ricorda:</strong> devi inviare la tua offerta entro
        <strong>${scadenzaOfferte}</strong>.
      </p>

      <p>
        <a href="${appUrl}/fanta/nominations"
           style="display:inline-block;padding:11px 24px;background:#1a3a2a;color:#fff;
                  border-radius:8px;text-decoration:none;font-weight:700;">
          🎯 Vai alle Nomination &amp; Offerte
        </a>
      </p>
    `;

    const subject = `🎯 Nomination chiuse — ${nominations.length} giocatori in asta · Offerte entro ${scadenzaOfferte}`;

    // Invia a tutti i presidenti attivi con team (rispetta notifEmail)
    const tuttiPresidenti = await prisma.user.findMany({
      where:  { isActive: true, fantaTeam: { isNot: null } },
      select: { id: true },
    });
    const ids = tuttiPresidenti.map(u => u.id);
    await sendNotifEmailToMany(ids, subject, htmlContent);

    require('../services/whatsapp.service')
      .sendToGroup(`⏰ LE NOMINATION SONO CHIUSE!\n*${nominations.length} giocator${nominations.length === 1 ? 'e' : 'i'}* vanno all'asta! Preparate i portafogli — offerte entro *${scadenzaOfferte}* 🔥\nChi uscirà vincitore?!`, 'fine_nomination')
      .catch(() => {});

    await _saveIdempotenza(auctionKey);
    console.log(`[riepilogo-nom] Email inviata per ${auctionKey}: ${nominations.length} nomination, ${ids.length} presidenti`);

  } catch (err) {
    console.error('[riepilogo-nom] Errore:', err.message);
  }
}

async function _saveIdempotenza(auctionKey) {
  await prisma.parametro.upsert({
    where:  { chiave: PARAM_KEY },
    update: { valore: auctionKey },
    create: { chiave: PARAM_KEY, valore: auctionKey, descrizione: 'Data ultima asta per cui è stato inviato il riepilogo nomination' },
  });
  parametriService.invalidateCache();
}

/**
 * Registra il cron job (chiamato una sola volta da server.js).
 */
function scheduleRiepilogoNomination() {
  const cronManager = require('../lib/cron-manager');
  // Controlla ogni minuto
  cronManager.schedule('riepilogo-nomination', '* * * * *', 'Riepilogo Nomination', 'Email automatica 1 min dopo la chiusura delle nomination', _run);
  console.log('[riepilogo-nom] Job registrato (ogni minuto, Europe/Rome)');
}

module.exports = { scheduleRiepilogoNomination };
