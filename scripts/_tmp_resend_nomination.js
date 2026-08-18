// scripts/_tmp_resend_nomination.js
// Reinvio manuale della notifica "Nomination chiuse" con la scadenza offerte
// CORRETTA (termine offerte = SEMPRE 24h dopo il termine nomination, calcolato
// dall'auctionDate e mai da `now`).
// Uso: node scripts/_tmp_resend_nomination.js
// NON tocca l'idempotenza del job (`riepilogo_nomination_ultimo_invio`):
// il cron del server non farà doppi invii.
'use strict';

require('dotenv').config();

const prisma           = require('../src/lib/prisma');
const parametriService = require('../src/services/parametri.service');
const { sendNotifEmailToMany } = require('../src/services/email.service');
const {
  isOfferWindowOpen, getAuctionDayForOffers, getOffersDeadline,
} = require('../src/utils/nomination');

const GIORNI_IT = ['domenica', 'lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato'];
const _appUrl = () => (process.env.APP_URL || 'https://legamanageriale.it').replace(/\/$/, '');

(async () => {
  const { astaGiorno, oraChiusura, dateOverride } = await parametriService.getCalendarioNomination();
  const now = new Date();

  if (!isOfferWindowOpen(now, astaGiorno, oraChiusura, dateOverride)) {
    console.log('[resend] Fase offerte non attiva ora — nessun reinvio.');
    process.exit(0);
  }

  const auctionDate = getAuctionDayForOffers(now, astaGiorno, oraChiusura, dateOverride);
  const auctionKey  = auctionDate.toISOString().split('T')[0];

  // Scadenza offerte CORRETTA: auctionDate+1 alle oraChiusura (24h dopo le nomination)
  const deadlineOff  = getOffersDeadline(auctionDate, oraChiusura);
  const scadenzaOff = `${GIORNI_IT[deadlineOff.getDay()]} alle ore ${String(oraChiusura).padStart(2, '0')}:00`;
  console.log('[resend] Asta', auctionKey, '→ scadenza offerte:', scadenzaOff);

  const nominations = await prisma.nomination.findMany({
    where:   { auctionDate, status: { not: 'CANCELLED' } },
    include: {
      giocatore: {
        select: {
          nome: true, ruolo: true, ruoloEsteso: true, squadra: true, eta: true,
          quotazioni: { orderBy: { createdAt: 'desc' }, take: 1, select: { valore: true } },
        },
      },
      user: { select: { nickname: true, email: true, fantaTeam: { select: { nome: true } } } },
    },
    orderBy: [{ giocatore: { ruolo: 'asc' } }, { giocatore: { nome: 'asc' } }],
  });

  if (!nominations.length) {
    console.log('[resend] Nessuna nomination per', auctionKey, '— email non inviata.');
    process.exit(0);
  }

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
      <strong>${scadenzaOff}</strong>.
    </p>

    <p>
      <a href="${_appUrl()}/fanta/nominations"
         style="display:inline-block;padding:11px 24px;background:#1a3a2a;color:#fff;
                border-radius:8px;text-decoration:none;font-weight:700;">
        🎯 Vai alle Nomination &amp; Offerte
      </a>
    </p>
  `;

  const subject = `🎯 Nomination chiuse — ${nominations.length} giocatori in asta · Offerte entro ${scadenzaOff}`;

  const tutti = await prisma.user.findMany({
    where:  { isActive: true, fantaTeam: { isNot: null } },
    select: { id: true },
  });
  const ids = tutti.map(u => u.id);

  await sendNotifEmailToMany(ids, subject, htmlContent);
  console.log('[resend] Email inviata a', ids.length, 'presidenti — scadenza:', scadenzaOff);
  process.exit(0);
})().catch(err => {
  console.error('[resend] Errore:', err);
  process.exit(1);
});
