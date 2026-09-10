// src/jobs/cron-sync-tm.job.js
// Ogni giorno alle 03:00 (Europe/Rome): sync Transfermarkt automatico, ma eseguito
// solo quando la CADENZA configurata lo richiede (vedi sync-tm-cadence.service.js):
//   - dentro la finestra di mercato (estivo o invernale) → ogni `sync_tm_giorni_mercato`
//     giorni (default 1 = ogni giorno);
//   - fuori finestra → ogni `sync_tm_giorni_fuori` giorni (default 4).
// Quando la cadenza non è soddisfatta il job esce subito: nessuno scraping, nessuna
// email di riepilogo e nessun WhatsApp. Esecuzione manuale ("Avvia ora" da
// /admin/cron-jobs) → `force: true` bypassa il guard.
// Scrive nel DB SOLO se ci sono variazioni reali (prezzo, squadra, ruolo, nuovi, inattivi).
// Al termine: riallinea i ruoli dei giocatori LIBERI (senza contratto valido attivo).
// Invia sempre un riepilogo via email a REPORT_EMAIL con tutti gli eventi/errori occorsi.
'use strict';

const cron             = require('node-cron');
const prisma           = require('../lib/prisma');
const parametriService = require('../services/parametri.service');
const syncTmCadence    = require('../services/sync-tm-cadence.service');
const { syncQuotazioni }       = require('../services/sync-quotazioni.service');
const { createNotificaBanner } = require('../services/notifiche.service');
const { sendEmailTo }          = require('../services/email.service');
const { slugifyRuolo }         = require('../services/transfermarkt.service');

const PARAM_ENABLED = 'sync_tm_auto_enabled';
const REPORT_EMAIL  = 'mrdownload@gmail.com';

// ── Costruisce l'HTML di riepilogo ────────────────────────────────────────────
function _buildReportHtml({ startedAt, stats, ruoliAggiornati, logLines, fatalError }) {
  const elapsed = Math.round((Date.now() - startedAt) / 1000);
  const hasChanges = (stats?.realChanges || 0) > 0;
  const hasErrors  = logLines.some(l => l.level === 'error' || l.level === 'warn');

  const statusColor = fatalError ? '#dc2626' : hasErrors ? '#d97706' : hasChanges ? '#16a34a' : '#6b7280';
  const statusLabel = fatalError ? '❌ Errore fatale' : hasErrors ? '⚠️ Completato con avvisi' : hasChanges ? '✅ Completato' : '⏭️ Nessuna modifica';

  const kpiRow = (label, val, color = '#111827') =>
    `<tr><td style="padding:6px 14px;color:#6b7280;font-size:.88rem;">${label}</td><td style="padding:6px 14px;font-weight:700;color:${color};">${val}</td></tr>`;

  const logRows = logLines.map(l => {
    const bg    = l.level === 'error' ? '#fef2f2' : l.level === 'warn' ? '#fffbeb' : 'transparent';
    const color = l.level === 'error' ? '#dc2626' : l.level === 'warn' ? '#d97706' : '#374151';
    const icon  = l.level === 'error' ? '✗' : l.level === 'warn' ? '⚠' : l.level === 'success' ? '✓' : '·';
    return `<tr style="background:${bg};"><td style="padding:4px 12px;font-family:monospace;font-size:.82rem;color:${color};">${icon} ${_esc(l.msg)}</td></tr>`;
  }).join('');

  return `
    <p style="margin:0 0 18px;">Riepilogo esecuzione del <strong>${new Date(startedAt).toLocaleString('it-IT')}</strong> (durata: ${elapsed}s).</p>

    <div style="display:inline-block;padding:6px 16px;border-radius:20px;font-weight:700;font-size:.9rem;background:${statusColor};color:#fff;margin-bottom:18px;">${statusLabel}</div>

    ${fatalError ? `<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:12px 16px;margin-bottom:18px;font-family:monospace;font-size:.82rem;color:#dc2626;white-space:pre-wrap;">${_esc(fatalError)}</div>` : ''}

    <table style="border-collapse:collapse;width:100%;margin-bottom:22px;">
      <thead><tr style="background:#f3f4f6;"><th colspan="2" style="padding:8px 14px;text-align:left;font-size:.8rem;text-transform:uppercase;letter-spacing:.5px;color:#6b7280;">Statistiche scraping</th></tr></thead>
      <tbody>
        ${kpiRow('Giocatori aggiornati', stats?.aggiornati ?? '—')}
        ${kpiRow('Nuovi giocatori', stats?.nuovi ?? '—', stats?.nuovi > 0 ? '#16a34a' : '#111827')}
        ${kpiRow('Giocatori inattivati', stats?.inattivi ?? '—', stats?.inattivi > 0 ? '#d97706' : '#111827')}
        ${kpiRow('Variazioni reali', stats?.realChanges ?? '—', (stats?.realChanges || 0) > 0 ? '#16a34a' : '#6b7280')}
        ${kpiRow('Squadre OK', stats?.squadreOk ?? '—', '#16a34a')}
        ${kpiRow('Squadre KO', stats?.squadreKo ?? '—', (stats?.squadreKo || 0) > 0 ? '#dc2626' : '#6b7280')}
        ${kpiRow('Errori di riga', stats?.erroriRiga ?? '—', (stats?.erroriRiga || 0) > 0 ? '#dc2626' : '#6b7280')}
        ${kpiRow('Ruoli riallineati (liberi)', ruoliAggiornati)}
      </tbody>
    </table>

    ${logRows ? `
    <details>
      <summary style="cursor:pointer;font-size:.85rem;font-weight:700;color:#374151;margin-bottom:8px;">📋 Log completo (${logLines.length} righe)</summary>
      <table style="border-collapse:collapse;width:100%;margin-top:8px;">${logRows}</table>
    </details>` : ''}
  `;
}

function _esc(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

// ── Riallinea ruoli dei giocatori senza contratto attivo ──────────────────────
async function _riallineaRuoliLiberi(logLines) {
  const ruoliMap = await parametriService.getRuoliTM();
  if (!ruoliMap || Object.keys(ruoliMap).length === 0) return { aggiornati: 0 };

  const conContratto = await prisma.contratto.findMany({
    where:  { valido: true },
    select: { giocatoreId: true },
  });
  const idBloccati = new Set(conContratto.map(c => c.giocatoreId));

  const giocatori = await prisma.giocatore.findMany({
    where:  { active: true },
    select: { id: true, ruolo: true, ruoloEsteso: true },
  });

  let aggiornati = 0;
  for (const g of giocatori) {
    if (idBloccati.has(g.id) || !g.ruoloEsteso) continue;
    const slug      = slugifyRuolo(g.ruoloEsteso);
    const nuovoRuolo = ruoliMap[slug];
    if (!nuovoRuolo || nuovoRuolo === g.ruolo) continue;
    await prisma.giocatore.update({ where: { id: g.id }, data: { ruolo: nuovoRuolo } });
    aggiornati++;
  }
  if (aggiornati > 0) logLines.push({ level: 'info', msg: `Riallineamento ruoli: ${aggiornati} giocatori liberi aggiornati` });
  return { aggiornati };
}

// ── Job principale ────────────────────────────────────────────────────────────
// opts.ignoraCadenza = true (esecuzione manuale admin) → ignora il guard di cadenza.
async function _run(opts = {}) {
  const startedAt  = Date.now();
  const logLines   = []; // { level: 'info'|'warn'|'error'|'success', msg: string }
  let   stats      = null;
  let   ruoliAggiornati = 0;
  let   fatalError = null;

  const log = (level, msg) => {
    console.log(`[sync-tm-auto][${level}] ${msg}`);
    logLines.push({ level, msg });
  };

  try {
    const params = await parametriService.getAll();
    if (params[PARAM_ENABLED] === 'false' || params[PARAM_ENABLED] === '0') {
      console.log('[sync-tm-auto] Disabilitato via parametro — skip');
      return; // nessuna email se job disabilitato
    }

    // ── Guard cadenza ────────────────────────────────────────────────────────
    // Il cron gira ogni giorno, ma lo scraping parte solo se è trascorso
    // l'intervallo configurato (in finestra di mercato / fuori finestra).
    if (!(opts && opts.ignoraCadenza)) {
      const stato = await syncTmCadence.getStato();
      if (!stato.esegui) {
        console.log(`[sync-tm-auto] Skip per cadenza — ${syncTmCadence.motivoSkip(stato)}`);
        return; // nessuno scraping, nessuna email, nessun WhatsApp
      }
      console.log(`[sync-tm-auto] Cadenza OK (${stato.finestreEtichetta} · ogni ${stato.cadenzaGiorni} gg) — avvio`);
    } else {
      console.log('[sync-tm-auto] Esecuzione forzata (manuale) — guard cadenza ignorato');
    }

    log('info', 'Avvio sync Transfermarkt automatico…');

    stats = await syncQuotazioni(
      (evt) => {
        if (!evt?.msg) return;
        const level = evt.type === 'error' ? 'error' : evt.type === 'warn' ? 'warn' : evt.type === 'success' ? 'success' : 'info';
        log(level, evt.msg);
      },
      null,
      null,
      { skipUnchanged: true },
    );

    if ((stats.realChanges || 0) === 0) {
      log('info', 'Nessuna variazione reale — DB invariato');
    } else {
      log('success', `Modifiche: ${stats.realChanges} (nuovi:${stats.nuovi} inattivi:${stats.inattivi} aggiornati:${stats.aggiornati})`);

      // Riallinea ruoli giocatori liberi
      try {
        ({ aggiornati: ruoliAggiornati } = await _riallineaRuoliLiberi(logLines));
      } catch (err) {
        log('error', `Riallineamento ruoli fallito: ${err.message}`);
      }

      // Banner agli admin
      try {
        const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true }, select: { id: true } });
        const msg = `🔄 Sync TM automatico: ${stats.nuovi} nuovi · ${stats.aggiornati} aggiornati · ${stats.inattivi} inattivi${ruoliAggiornati ? ` · ${ruoliAggiornati} ruoli riallineati` : ''}`;
        for (const admin of admins) await createNotificaBanner(admin.id, msg, '/admin/pannello');
      } catch (err) {
        log('error', `Banner admin fallito: ${err.message}`);
      }
    }

    // Rientro in Serie A → Prelazione/PropostaRiscatto ai presidenti con contratto
    // ancora "vivo" (stessa logica del sync manuale importTransfermarkt, ora anche
    // con lo scraping automatico). No-op se fuori finestra di mercato.
    const rientrati = (stats && stats.rientrati) || [];
    if (rientrati.length > 0) {
      log('info', `🔁 Rientrati in Serie A rilevati (${rientrati.length}): ${rientrati.map(r => r.nome).join(', ')}`);
      try {
        const { checkRientriAndNotify } = require('../services/riscatto-rientro.service');
        await checkRientriAndNotify(rientrati);
      } catch (err) {
        log('error', `Check rientri/prelazioni fallito: ${err.message}`);
      }
    }

    if ((stats.squadreKo || 0) > 0)  log('warn',  `Squadre con errori scraping: ${stats.squadreKo}`);
    if ((stats.erroriRiga || 0) > 0) log('warn',  `Errori singoli giocatori: ${stats.erroriRiga}`);

  } catch (err) {
    fatalError = `${err.message}\n${err.stack || ''}`;
    console.error('[sync-tm-auto] Errore fatale:', err.message);
    logLines.push({ level: 'error', msg: `Errore fatale: ${err.message}` });
  }

  // ── Timer cadenza ─────────────────────────────────────────────────────────
  // Solo un run NON fatale aggiorna l'ultimo sync: se lo scraping è fallito il job
  // riprova al prossimo giro (ogni giorno alle 03:00).
  if (!fatalError) {
    try {
      await syncTmCadence.segnaEseguito();
    } catch (err) {
      logLines.push({ level: 'warn', msg: `Aggiornamento timer cadenza fallito: ${err.message}` });
    }
  }

  // ── Email di riepilogo ────────────────────────────────────────────────────
  try {
    const hasErrors = fatalError || (stats?.squadreKo || 0) > 0 || (stats?.erroriRiga || 0) > 0;
    const subject = hasErrors
      ? `⚠️ Sync TM automatico — errori rilevati (${new Date().toLocaleDateString('it-IT')})`
      : `✅ Sync TM automatico — ${(stats?.realChanges || 0) > 0 ? `${stats.realChanges} modifiche` : 'nessuna modifica'} (${new Date().toLocaleDateString('it-IT')})`;

    await sendEmailTo(
      REPORT_EMAIL,
      subject,
      _buildReportHtml({ startedAt, stats, ruoliAggiornati, logLines, fatalError }),
    );
  } catch (mailErr) {
    console.error('[sync-tm-auto] Invio email riepilogo fallito:', mailErr.message);
  }

  // ── WhatsApp: breve esito al gruppo di default ────────────────────────────
  try {
    const { sendToGroup } = require('../services/whatsapp.service');

    let waMsg;
    if (fatalError) {
      waMsg = `❌ *Sync quotazioni FALLITO*\n${String(fatalError).split('\n')[0]}`;
    } else if ((stats?.squadreKo || 0) > 0 || (stats?.erroriRiga || 0) > 0) {
      waMsg = `⚠️ *Sync quotazioni* completato con errori:\n${stats.squadreKo || 0} squadre KO · ${stats.erroriRiga || 0} errori riga\nModifiche: ${stats.realChanges ?? 0}`;
    } else if ((stats?.realChanges || 0) > 0) {
      waMsg = `✅ *Sync quotazioni* completato!\n${stats.realChanges} modifiche (nuovi:${stats.nuovi ?? 0} · inattivi:${stats.inattivi ?? 0} · aggiornati:${stats.aggiornati ?? 0})${ruoliAggiornati ? `\n${ruoliAggiornati} ruoli riallineati` : ''}`;
    } else {
      waMsg = `⏭️ *Sync quotazioni*: nessuna variazione — DB già aggiornato`;
    }

    await sendToGroup(waMsg); // senza tipo → gruppo di default (whatsapp_group_id)
  } catch (waErr) {
    console.error('[sync-tm-auto] Invio WhatsApp esito fallito:', waErr.message);
  }
}

function scheduleSyncTM() {
  const cronManager = require('../lib/cron-manager');
  // Il cron gira OGNI giorno: la cadenza effettiva (1 gg in finestra di mercato,
  // 4 gg fuori) è applicata dal guard interno al job → vedi /admin/parametri.
  cronManager.schedule(
    'sync-tm',
    '0 3 * * *',
    'Sync Transfermarkt',
    'Ogni giorno alle 03:00: esegue ogni N giorni secondo la cadenza configurata (default 1 in finestra di mercato · 4 fuori finestra)',
    _run,
  );
  console.log('[sync-tm-auto] Job registrato (check giornaliero alle 03:00, Europe/Rome — cadenza da parametri)');
}

module.exports = { scheduleSyncTM };
