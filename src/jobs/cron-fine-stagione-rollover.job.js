// src/jobs/cron-fine-stagione-rollover.job.js
// 1° luglio 02:00 (Europe/Rome): esegue step 3 (svincoli) + step 4 (rinnovi) in transazione atomica.
// Parte solo se:
//   - `fine_stagione_rollover_pronto` == stagione corrente (step 2 già completato)
//   - `fine_stagione_rollover_bloccato` != 'true' (non bloccato dall'admin)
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
const PARAM_ENABLED  = 'fine_stagione_rollover_auto_enabled';
// Parametro che registra la stagione già rolloverata (idempotenza)
const PARAM_ESEGUITO = 'fine_stagione_rollover_eseguito';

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
  let skipReason  = null;

  try {
    const params = await parametriService.getAll();

    if (params[PARAM_ENABLED] === 'false' || params[PARAM_ENABLED] === '0') {
      console.log('[fine-stagione-rollover] Disabilitato via parametro — skip');
      return;
    }

    const ctx = await fineStagione._buildCtx();

    // Idempotenza: già eseguito per questa stagione?
    if (params[PARAM_ESEGUITO] === ctx.stagioneOld) {
      console.log(`[fine-stagione-rollover] Rollover già eseguito per stagione ${ctx.stagioneOld} — skip`);
      return;
    }

    // Verifica prerequisito: step 2 completato
    if (params[PARAM_PRONTO] !== ctx.stagioneOld) {
      skipReason = `Step 2 non ancora completato per stagione ${ctx.stagioneOld} (fine_stagione_rollover_pronto="${params[PARAM_PRONTO] ?? 'n/d'}").`;
      console.warn(`[fine-stagione-rollover] ${skipReason}`);
    }

    // Verifica veto admin
    if (!skipReason && params[PARAM_BLOCCATO] === 'true') {
      skipReason = 'Rollover bloccato manualmente dall\'admin (fine_stagione_rollover_bloccato=true).';
      console.warn(`[fine-stagione-rollover] ${skipReason}`);
    }

    if (skipReason) {
      // Notifica admin del blocco
      const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true }, select: { id: true } });
      for (const a of admins) {
        await createNotificaBanner(a.id, `⚠️ Rollover automatico non partito: ${skipReason}`, '/admin/fine-stagione');
      }
    } else {
      const admin = await _getSysAdmin();
      if (!admin) { console.error('[fine-stagione-rollover] Nessun admin di sistema'); return; }

      console.log(`[fine-stagione-rollover] Avvio rollover (step 3+4) per stagione ${ctx.stagioneOld}…`);
      result = await fineStagione._executeRolloverCore(admin.id);
      console.log(`[fine-stagione-rollover] ${result.svincoli} svincoli · ${result.rinnovi} rinnovi`);

      // Segna come eseguito per questa stagione
      await prisma.parametro.upsert({
        where:  { chiave: PARAM_ESEGUITO },
        update: { valore: ctx.stagioneOld },
        create: { chiave: PARAM_ESEGUITO, valore: ctx.stagioneOld, descrizione: 'Stagione per cui il rollover automatico (step 3+4) è stato completato' },
      });
      parametriService.invalidateCache();

      // Banner a tutti gli admin
      const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true }, select: { id: true } });
      for (const a of admins) {
        await createNotificaBanner(a.id, `🏁 Rollover fine stagione completato: ${result.svincoli} svincoli · ${result.rinnovi} rinnovi. Stagione ${ctx.stagioneNew} attiva.`, '/admin/fine-stagione');
      }

      // Notifica ai presidenti (svincoli) → già gestita da withMovimentoNotifiche
    }

  } catch (err) {
    fatalError = `${err.message}\n${err.stack || ''}`;
    console.error('[fine-stagione-rollover] Errore fatale:', err.message);
  }

  // ── Email di riepilogo ──────────────────────────────────────────────────────
  try {
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    const appUrl  = (process.env.APP_URL || 'https://legamanageriale.it').replace(/\/$/, '');

    let html = `<p>Eseguito il <strong>${new Date(startedAt).toLocaleString('it-IT')}</strong> (${elapsed}s)</p>`;

    if (skipReason) {
      html += `<div style="background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;padding:12px;margin-bottom:16px;color:#92400e;">⚠️ ${_esc(skipReason)}</div>`;
      html += `<p><a href="${appUrl}/admin/fine-stagione">Vai alla pagina Fine Stagione</a> per eseguire il rollover manualmente.</p>`;
    } else if (fatalError) {
      html += `<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:12px;margin-bottom:16px;font-family:monospace;font-size:.82rem;color:#dc2626;white-space:pre-wrap;">${_esc(fatalError)}</div>`;
      html += `<p>Il rollover <strong>non è stato completato</strong>. Eseguilo manualmente da <a href="${appUrl}/admin/fine-stagione">Admin → Fine Stagione</a>.</p>`;
    } else if (result) {
      html += `
        <p>🏁 Rollover stagione <strong>${result.stagioneOld}</strong> → <strong>${result.stagioneNew}</strong> completato con successo.</p>
        <table style="border-collapse:collapse;width:300px;margin:12px 0;">
          <tr><td style="padding:6px 12px;background:#f0fdf4;font-weight:700;">Svincoli eseguiti</td><td style="padding:6px 12px;font-weight:800;color:#16a34a;">${result.svincoli}</td></tr>
          <tr><td style="padding:6px 12px;">Rinnovi applicati</td><td style="padding:6px 12px;font-weight:800;color:#2563eb;">${result.rinnovi}</td></tr>
        </table>
        <p><a href="${appUrl}/admin/fine-stagione">Vai alla pagina Fine Stagione</a> per verificare i dettagli.</p>
      `;
    }

    const subject = fatalError
      ? `❌ Rollover Fine Stagione — ERRORE (${new Date().toLocaleDateString('it-IT')})`
      : skipReason
        ? `⚠️ Rollover Fine Stagione — NON ESEGUITO (${new Date().toLocaleDateString('it-IT')})`
        : `🏁 Rollover Fine Stagione completato — ${result?.svincoli} svincoli · ${result?.rinnovi} rinnovi (${new Date().toLocaleDateString('it-IT')})`;

    await sendEmailTo(REPORT_EMAIL, subject, html);
  } catch (mailErr) {
    console.error('[fine-stagione-rollover] Invio email fallito:', mailErr.message);
  }
}

function scheduleFineStagioneRollover() {
  const cronManager = require('../lib/cron-manager');
  // 1° luglio ore 02:00
  cronManager.schedule('fine-stagione-rollover', '0 2 1 7 *', 'Fine Stagione — Rollover (Step 3+4)', 'Svincoli + rinnovi: 1° luglio 02:00', _run);
  console.log('[fine-stagione-rollover] Job registrato (1° luglio 02:00, Europe/Rome)');
}

module.exports = { scheduleFineStagioneRollover };
