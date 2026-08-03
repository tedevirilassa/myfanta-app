// Script di test: esegue syncQuotazioni su UNA squadra e invia l'email di riepilogo.
// Usage: node scripts/_test-sync-email.js [NomeSquadra]
// Default squadra: Atalanta
'use strict';

require('dotenv').config();
const { syncQuotazioni } = require('../src/services/sync-quotazioni.service');
const { sendEmailTo }    = require('../src/services/email.service');

const REPORT_EMAIL = 'mrdownload@gmail.com';
const squadra = process.argv[2] || 'Atalanta';

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildHtml({ startedAt, squadra, stats, logLines }) {
  const elapsed    = Math.round((Date.now() - startedAt) / 1000);
  const hasChanges = (stats?.realChanges || 0) > 0;

  const kpi = (label, val, color = '#111827') =>
    `<tr><td style="padding:6px 14px;color:#6b7280;font-size:.88rem;">${label}</td><td style="padding:6px 14px;font-weight:700;color:${color};">${val}</td></tr>`;

  const logRows = logLines.map(l => {
    const bg    = l.level === 'error' ? '#fef2f2' : l.level === 'warn' ? '#fffbeb' : 'transparent';
    const color = l.level === 'error' ? '#dc2626' : l.level === 'warn' ? '#d97706' : '#374151';
    const icon  = l.level === 'error' ? '✗' : l.level === 'warn' ? '⚠' : '·';
    return `<tr style="background:${bg};"><td style="padding:4px 12px;font-family:monospace;font-size:.82rem;color:${color};">${icon} ${esc(l.msg)}</td></tr>`;
  }).join('');

  return `
    <p style="margin:0 0 12px;"><strong>Test sync singola squadra: ${esc(squadra)}</strong></p>
    <p style="margin:0 0 18px;color:#6b7280;">Avviato: ${new Date(startedAt).toLocaleString('it-IT')} — durata: ${elapsed}s</p>
    <table style="border-collapse:collapse;width:100%;margin-bottom:22px;">
      <thead><tr style="background:#f3f4f6;">
        <th colspan="2" style="padding:8px 14px;text-align:left;font-size:.8rem;text-transform:uppercase;letter-spacing:.5px;color:#6b7280;">Statistiche</th>
      </tr></thead>
      <tbody>
        ${kpi('Giocatori aggiornati (dati cambiati)', stats?.aggiornati ?? '—', (stats?.aggiornati || 0) > 0 ? '#16a34a' : '#6b7280')}
        ${kpi('Giocatori invariati (trovati, no variazioni)', stats?.invariati ?? '—')}
        ${kpi('Nuovi giocatori', stats?.nuovi ?? '—', (stats?.nuovi || 0) > 0 ? '#16a34a' : '#111827')}
        ${kpi('Giocatori inattivati', stats?.inattivi ?? '—')}
        ${kpi('Variazioni reali al DB', stats?.realChanges ?? '—', hasChanges ? '#16a34a' : '#6b7280')}
        ${kpi('Errori di riga', stats?.erroriRiga ?? '—', (stats?.erroriRiga || 0) > 0 ? '#dc2626' : '#6b7280')}
      </tbody>
    </table>
    ${logRows ? `<details><summary style="cursor:pointer;font-size:.85rem;font-weight:700;color:#374151;margin-bottom:8px;">📋 Log (${logLines.length} righe)</summary><table style="border-collapse:collapse;width:100%;">${logRows}</table></details>` : ''}
  `;
}

(async () => {
  const startedAt = Date.now();
  const logLines  = [];
  let stats = null;

  console.log(`[test-sync] Avvio sync per squadra: ${squadra}`);

  try {
    stats = await syncQuotazioni(
      (evt) => {
        if (!evt?.msg) return;
        const level = evt.type === 'error' ? 'error' : evt.type === 'warn' ? 'warn' : evt.type === 'success' ? 'success' : 'info';
        console.log(`  [${level}] ${evt.msg}`);
        logLines.push({ level, msg: evt.msg });
      },
      squadra,
      null,
      { skipUnchanged: true },
    );

    console.log('\n[test-sync] Stats finali:');
    console.log(`  aggiornati (dati cambiati): ${stats.aggiornati}`);
    console.log(`  invariati  (trovati, no Δ): ${stats.invariati}`);
    console.log(`  nuovi:                      ${stats.nuovi}`);
    console.log(`  inattivi:                   ${stats.inattivi}`);
    console.log(`  realChanges:                ${stats.realChanges}`);

  } catch (err) {
    console.error('[test-sync] Errore:', err.message);
    logLines.push({ level: 'error', msg: err.message });
  }

  // Invia email di riepilogo
  try {
    const subject = `[TEST] Sync TM — ${squadra} — aggiornati:${stats?.aggiornati ?? '?'} invariati:${stats?.invariati ?? '?'}`;
    await sendEmailTo(REPORT_EMAIL, subject, buildHtml({ startedAt, squadra, stats, logLines }));
    console.log(`\n[test-sync] Email inviata a ${REPORT_EMAIL}`);
  } catch (err) {
    console.error('[test-sync] Invio email fallito:', err.message);
  }

  process.exit(0);
})();
