// src/jobs/riepilogo-mercato-p2p.job.js
// Ogni lunedì alle 08:00 (Europe/Rome) invia un riepilogo settimanale a tutti i
// presidenti con le trattative P2P concluse (COMPLETED o COMPLETED_DEFERRED) nei 7 giorni precedenti.
//
// Idempotenza: parametro DB `riepilogo_mercato_p2p_ultimo_invio` = YYYY-WNN (settimana ISO).
// Non invia due volte per la stessa settimana.
'use strict';

const cron             = require('node-cron');
const prisma           = require('../lib/prisma');
const parametriService = require('../services/parametri.service');
const { sendNotifEmailToMany }  = require('../services/email.service');
const { createNotificaBanner }  = require('../services/notifiche.service');

const PARAM_KEY = 'riepilogo_mercato_p2p_ultimo_invio';

function _appUrl() {
  return (process.env.APP_URL || 'https://legamanageriale.it').replace(/\/$/, '');
}

// Calcola chiave settimana ISO: "2025-W03"
function _weekKey(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function _fmt(v) {
  return `€ ${Number(v).toFixed(2)} M`;
}

async function _run() {
  try {
    const now     = new Date();
    const weekKey = _weekKey(now);

    const ultimoInvio = await prisma.parametro.findUnique({ where: { chiave: PARAM_KEY } });
    if (ultimoInvio?.valore === weekKey) {
      console.log('[riepilogo-p2p] Riepilogo già inviato per', weekKey);
      return;
    }

    const dal = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    const trattative = await prisma.trattativaMercato.findMany({
      where: {
        stato:     { in: ['COMPLETED', 'COMPLETED_DEFERRED'] },
        updatedAt: { gte: dal },
      },
      include: {
        giocatore:           { select: { nome: true, ruolo: true, squadra: true } },
        fantaTeamMittente:   { select: { nome: true } },  // acquirente
        fantaTeamRicevente:  { select: { nome: true } },  // cedente
      },
      orderBy: { updatedAt: 'desc' },
    });

    if (!trattative.length) {
      console.log('[riepilogo-p2p] Nessuna trattativa conclusa nell\'ultima settimana');
      await _saveIdempotenza(weekKey);
      return;
    }

    const n      = trattative.length;
    const appUrl = _appUrl();

    const righeTabella = trattative.map(t => {
      const tipo    = t.tipoContratto === 'Prestito' ? 'Prestito' : 'Acquisto';
      const statoTag = t.stato === 'COMPLETED_DEFERRED' ? '⏳ Differita' : '✅ Completata';
      const clausola = t.clausola
        ? `<br><small style="color:#6b7280;">${t.clausola.replace(/([A-Z])/g, ' $1').trim()} ${_fmt(t.importoClausola)}</small>`
        : '';
      return `
        <tr>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;font-weight:600;">${t.giocatore.nome}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:center;">${t.giocatore.ruolo}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${t.giocatore.squadra || '—'}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${t.fantaTeamMittente.nome}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${t.fantaTeamRicevente.nome}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:right;font-variant-numeric:tabular-nums;">${_fmt(t.importoOfferta)}${clausola}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:center;">${tipo}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;font-size:.85em;">${statoTag}</td>
        </tr>`;
    }).join('');

    const htmlContent = `
      <p>Ecco il riepilogo delle <strong>${n} trattativ${n === 1 ? 'a' : 'e'} P2P</strong> conclus${n === 1 ? 'a' : 'e'} nell'ultima settimana:</p>

      <table style="width:100%;border-collapse:collapse;font-size:.9rem;margin:16px 0;">
        <thead>
          <tr style="background:#1a3a2a;color:#fff;">
            <th style="padding:9px 12px;text-align:left;">Giocatore</th>
            <th style="padding:9px 12px;text-align:center;">R</th>
            <th style="padding:9px 12px;text-align:left;">Squadra Reale</th>
            <th style="padding:9px 12px;text-align:left;">Acquirente</th>
            <th style="padding:9px 12px;text-align:left;">Cedente</th>
            <th style="padding:9px 12px;text-align:right;">Importo</th>
            <th style="padding:9px 12px;text-align:center;">Tipo</th>
            <th style="padding:9px 12px;text-align:center;">Stato</th>
          </tr>
        </thead>
        <tbody>${righeTabella}</tbody>
      </table>

      <p>
        <a href="${appUrl}/fanta/archivio-mercato?settimana=1"
           style="display:inline-block;padding:11px 24px;background:#1a3a2a;color:#fff;
                  border-radius:8px;text-decoration:none;font-weight:700;">
          🔄 Vai al Mercato
        </a>
      </p>
    `;

    const subject = `🔄 Mercato P2P — ${n} trattativ${n === 1 ? 'a' : 'e'} conclus${n === 1 ? 'a' : 'e'} questa settimana`;

    const tuttiPresidenti = await prisma.user.findMany({
      where:  { isActive: true, fantaTeam: { isNot: null } },
      select: { id: true },
    });
    const ids = tuttiPresidenti.map(u => u.id);

    await sendNotifEmailToMany(ids, subject, htmlContent);

    for (const { id } of tuttiPresidenti) {
      await createNotificaBanner(
        id,
        `${n} trattativ${n === 1 ? 'a' : 'e'} P2P conclus${n === 1 ? 'a' : 'e'} questa settimana`,
        '/fanta/archivio-mercato?settimana=1',
      );
    }

    // WhatsApp al gruppo
    const whatsapp = require('../services/whatsapp.service');
    const righeWA = trattative.map(t =>
      `  • ${t.giocatore.nome} (${t.giocatore.ruolo}): ${t.fantaTeamMittente.nome} ← ${t.fantaTeamRicevente.nome}, ${_fmt(t.importoOfferta)}`
    ).join('\n');
    whatsapp.sendToGroup(`� FLASH MERCATO — Settimana in cifre!\n${n} trasferiment${n === 1 ? 'o' : 'i'} conclus${n === 1 ? 'o' : 'i'} in 7 giorni:\n\n${righeWA}\n\nIl mercato P2P non si ferma mai! 💼`, 'acquisto_p2p').catch(() => {});

    await _saveIdempotenza(weekKey);
    console.log(`[riepilogo-p2p] Inviato per ${weekKey}: ${n} trattative, ${ids.length} presidenti`);

  } catch (err) {
    console.error('[riepilogo-p2p] Errore:', err.message);
  }
}

async function _saveIdempotenza(weekKey) {
  await prisma.parametro.upsert({
    where:  { chiave: PARAM_KEY },
    update: { valore: weekKey },
    create: {
      chiave:      PARAM_KEY,
      valore:      weekKey,
      descrizione: 'Settimana ISO per cui è stato inviato l\'ultimo riepilogo trattative P2P',
    },
  });
  parametriService.invalidateCache();
}

/**
 * Registra il cron job (chiamato una sola volta da server.js).
 * Ogni lunedì alle 08:00 (Europe/Rome).
 */
function scheduleRiepilogoMercatoP2P() {
  const cronManager = require('../lib/cron-manager');
  cronManager.schedule('riepilogo-mercato-p2p', '0 8 * * 1', 'Riepilogo Mercato P2P', 'Email + banner riepilogo trattative settimanali ogni lunedì alle 08:00', _run);
  console.log('[riepilogo-p2p] Job registrato (lunedì 08:00, Europe/Rome)');
}

module.exports = { scheduleRiepilogoMercatoP2P };
