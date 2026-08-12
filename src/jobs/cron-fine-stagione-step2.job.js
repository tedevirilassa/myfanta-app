// src/jobs/cron-fine-stagione-step2.job.js
// 30 giugno 05:00 (Europe/Rome): esegue la decisione rinnovi (APPROVED/REJECTED)
// in base al salary cap e invia email di preview all'admin con l'anteprima.
// Imposta il parametro `fine_stagione_rollover_pronto=true` per sbloccare il rollover del 1° luglio.
'use strict';

const cron             = require('node-cron');
const prisma           = require('../lib/prisma');
const parametriService = require('../services/parametri.service');
const { sendEmailTo }  = require('../services/email.service');
const { createNotificaBanner } = require('../services/notifiche.service');
const fineStagione     = require('../controllers/fine-stagione.controller');

const REPORT_EMAIL   = 'mrdownload@gmail.com';
const PARAM_PRONTO   = 'fine_stagione_rollover_pronto';
const PARAM_BLOCCATO = 'fine_stagione_rollover_bloccato';
// Esecuzione abilitata via parametro DB (default true)
const PARAM_ENABLED  = 'fine_stagione_step2_auto_enabled';

async function _getSysAdmin() {
  return prisma.user.findFirst({ where: { role: 'ADMIN', isActive: true }, select: { id: true, email: true, nickname: true } });
}

function _esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function _run() {
  const startedAt = Date.now();
  let fatalError  = null;
  let result      = null;

  try {
    const params = await parametriService.getAll();
    if (params[PARAM_ENABLED] === 'false' || params[PARAM_ENABLED] === '0') {
      console.log('[fine-stagione-step2] Disabilitato via parametro — skip');
      return;
    }

    const admin = await _getSysAdmin();
    if (!admin) { console.error('[fine-stagione-step2] Nessun admin di sistema'); return; }

    // Verifica che il rollover non sia già stato eseguito questa stagione
    const ctx = await fineStagione._buildCtx();
    const paramPronte = params[PARAM_PRONTO];
    if (paramPronte === ctx.stagioneOld) {
      console.log(`[fine-stagione-step2] Step 2 già eseguito per stagione ${ctx.stagioneOld} — skip`);
      return;
    }

    console.log(`[fine-stagione-step2] Avvio decisione rinnovi per stagione ${ctx.stagioneOld}…`);
    result = await fineStagione._executeStep2Core(admin.id);
    console.log(`[fine-stagione-step2] ${result.approved} APPROVED · ${result.rejected} REJECTED · cap ${result.cap.toFixed(2)} M`);

    // Segna come "pronto per rollover" e azzera eventuale veto precedente
    await prisma.parametro.upsert({
      where:  { chiave: PARAM_PRONTO },
      update: { valore: ctx.stagioneOld },
      create: { chiave: PARAM_PRONTO, valore: ctx.stagioneOld, descrizione: 'Stagione per cui lo step 2 automatico è stato completato' },
    });
    await prisma.parametro.upsert({
      where:  { chiave: PARAM_BLOCCATO },
      update: { valore: 'false' },
      create: { chiave: PARAM_BLOCCATO, valore: 'false', descrizione: 'Se true blocca il rollover automatico (step 3+4) del 1° luglio' },
    });
    parametriService.invalidateCache();

    // Banner a tutti gli admin
    const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true }, select: { id: true } });
    for (const a of admins) {
      await createNotificaBanner(a.id, `🗓️ Fine stagione: decisione rinnovi completata — ${result.approved} rinnovati, ${result.rejected} svincolati. Il rollover (step 3+4) parte domani 1° luglio alle 02:00 salvo veto.`, '/admin/fine-stagione');
    }

  } catch (err) {
    fatalError = `${err.message}\n${err.stack || ''}`;
    console.error('[fine-stagione-step2] Errore:', err.message);
  }

  // ── Email di riepilogo ──────────────────────────────────────────────────────
  try {
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    const ok = !fatalError && result;

    const approved = result?.decisioni?.filter(d => d.verdetto === 'APPROVED') ?? [];
    const rejected = result?.decisioni?.filter(d => d.verdetto === 'REJECTED') ?? [];

    const rowsApproved = approved.map(d =>
      `<tr><td style="padding:5px 10px;">${_esc(d.giocatoreNome)}</td><td style="padding:5px 10px;">${_esc(d.teamNome)}</td><td style="padding:5px 10px;text-align:right">${d.ingaggio.toFixed(2)} M</td><td style="padding:5px 10px;">${d.nuovaDurata} anni</td></tr>`
    ).join('');
    const rowsRejected = rejected.map(d =>
      `<tr><td style="padding:5px 10px;color:#dc2626;">${_esc(d.giocatoreNome)}</td><td style="padding:5px 10px;">${_esc(d.teamNome)}</td><td style="padding:5px 10px;text-align:right">${d.ingaggio.toFixed(2)} M</td><td style="padding:5px 10px;color:#dc2626;">SVINCOLATO</td></tr>`
    ).join('');

    const html = `
      <p>Eseguito il <strong>${new Date(startedAt).toLocaleString('it-IT')}</strong> (${elapsed}s) — Stagione <strong>${result?.stagioneOld ?? '?'}</strong></p>
      ${fatalError ? `<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:12px;margin-bottom:16px;font-family:monospace;font-size:.82rem;color:#dc2626;white-space:pre-wrap;">${_esc(fatalError)}</div>` : ''}
      ${ok ? `
      <p>Salary cap calcolato: <strong>${result.cap.toFixed(2)} M</strong></p>
      <p>Il rollover (step 3+4) partirà automaticamente il <strong>1° luglio alle 02:00</strong>.<br>
         Per bloccarlo vai su <a href="${process.env.APP_URL || 'https://legamanageriale.it'}/admin/fine-stagione">Admin → Fine Stagione</a> e clicca "⛔ Blocca rollover automatico".</p>
      ${approved.length > 0 ? `
      <h3 style="color:#16a34a;margin-top:18px;">✅ Rinnovi approvati (${approved.length})</h3>
      <table style="border-collapse:collapse;width:100%;font-size:.85rem;">
        <thead><tr style="background:#f0fdf4;"><th style="padding:5px 10px;text-align:left;">Giocatore</th><th>Team</th><th>Ingaggio</th><th>Durata</th></tr></thead>
        <tbody>${rowsApproved}</tbody>
      </table>` : '<p style="color:#6b7280;">Nessun rinnovo approvato.</p>'}
      ${rejected.length > 0 ? `
      <h3 style="color:#dc2626;margin-top:18px;">❌ Rinnovi bocciati → svincolo (${rejected.length})</h3>
      <table style="border-collapse:collapse;width:100%;font-size:.85rem;">
        <thead><tr style="background:#fef2f2;"><th style="padding:5px 10px;text-align:left;">Giocatore</th><th>Team</th><th>Ingaggio richiesto</th><th>Esito</th></tr></thead>
        <tbody>${rowsRejected}</tbody>
      </table>` : ''}
      ` : ''}
    `;

    const subject = fatalError
      ? `❌ Fine stagione Step 2 — ERRORE (${new Date().toLocaleDateString('it-IT')})`
      : `✅ Fine stagione Step 2 — ${result?.approved} rinnovati · ${result?.rejected} svincolati (${new Date().toLocaleDateString('it-IT')})`;

    await sendEmailTo(REPORT_EMAIL, subject, html);
  } catch (mailErr) {
    console.error('[fine-stagione-step2] Invio email fallito:', mailErr.message);
  }
}

function scheduleFineStagioneStep2() {
  const cronManager = require('../lib/cron-manager');
  // 30 giugno ore 05:00
  cronManager.schedule('fine-stagione-step2', '0 5 30 6 *', 'Fine Stagione — Step 2 (Decisione Rinnovi)', 'Approva/rifiuta proposte rinnovo in base al salary cap: 30 giugno 05:00', _run);
  console.log('[fine-stagione-step2] Job registrato (30 giugno 05:00, Europe/Rome)');
}

module.exports = { scheduleFineStagioneStep2 };
