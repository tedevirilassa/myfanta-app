// src/jobs/cron-anteprima-giornaliera.job.js
// Ogni giorno alle 09:00 (Europe/Rome): verifica quali job significativi girano
// domani e invia una email agli admin con la preview delle modifiche previste.
'use strict';

const cron             = require('node-cron');
const prisma           = require('../lib/prisma');
const parametriService = require('../services/parametri.service');
const syncTmCadence    = require('../services/sync-tm-cadence.service');
const { sendEmailTo }  = require('../services/email.service');
const fineStagione     = require('../controllers/fine-stagione.controller');

const REPORT_EMAIL = 'mrdownload@gmail.com';

function _esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function _fmt(v, decimals = 2) {
  return Number(v).toFixed(decimals) + ' M';
}

// ── Preview generators ─────────────────────────────────────────────────────

async function _previewSyncTM() {
  // Mostra giocatori con contratto valido su giocatori inattivi (indicatore di lavoro atteso)
  const count = await prisma.contratto.count({
    where: { valido: true, giocatore: { active: false, rosaGiocatori: { none: { categoria: 'U21' } } } },
  });
  const squadre = await parametriService.getSerieATeamNames() ?? [];
  return `<p>Il job aggiornerà le quotazioni Transfermarkt per <strong>${squadre.length}</strong> squadre di Serie A.</p>
    ${count > 0 ? `<p>⚠️ Ci sono <strong>${count}</strong> contratti attivi su giocatori attualmente inattivi che potrebbero essere aggiornati.</p>` : ''}
    <p style="color:#6b7280;font-size:.85rem;">La scrittura avviene solo se ci sono variazioni reali nei dati TM.</p>`;
}

async function _previewSvincoliAlert() {
  const contratti = await prisma.contratto.findMany({
    where: { valido: true, giocatore: { active: false, rosaGiocatori: { none: { categoria: 'U21' } } } },
    select: { giocatore: { select: { nome: true, ruolo: true } }, fantaTeam: { select: { nome: true } } },
  });
  if (contratti.length === 0) return '<p style="color:#6b7280;">Nessun contratto attivo su giocatori inattivi al momento.</p>';
  const rows = contratti.map(c =>
    `<tr><td style="padding:5px 10px;">${_esc(c.giocatore.nome)}</td><td style="padding:5px 10px;">${c.giocatore.ruolo}</td><td style="padding:5px 10px;">${_esc(c.fantaTeam.nome)}</td></tr>`
  ).join('');
  return `<p>I seguenti <strong>${contratti.length}</strong> contratti sono attivi su giocatori non più presenti in Serie A:</p>
    <table style="border-collapse:collapse;width:100%;font-size:.85rem;">
      <thead><tr style="background:#fef2f2;"><th style="padding:5px 10px;text-align:left;">Giocatore</th><th>R.</th><th>Team</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p style="color:#6b7280;font-size:.85rem;">Il job invierà un banner admin, NON eseguirà svincoli.</p>`;
}

async function _previewP2P() {
  const dal = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const count = await prisma.trattativaMercato.count({
    where: { stato: { in: ['COMPLETED', 'COMPLETED_DEFERRED'] }, updatedAt: { gte: dal } },
  });
  if (count === 0) return '<p style="color:#6b7280;">Nessuna trattativa P2P conclusa nell\'ultima settimana.</p>';
  return `<p>Il riepilogo mercato P2P della settimana includerà <strong>${count}</strong> trattative concluse.</p>`;
}

async function _previewSnapshotSettimanale() {
  const params = await parametriService.getAll();
  const sf = await prisma.situazioneFinanziaria.findMany({ select: { nomePresidente: true, patrimonio: true, crediti: true } });
  const rows = sf.sort((a, b) => Number(b.patrimonio) - Number(a.patrimonio)).slice(0, 8).map(s =>
    `<tr><td style="padding:4px 10px;">${_esc(s.nomePresidente)}</td><td style="padding:4px 10px;text-align:right;">${_fmt(s.patrimonio)}</td><td style="padding:4px 10px;text-align:right;">${_fmt(s.crediti)}</td></tr>`
  ).join('');
  return `<p>Lo snapshot settimanale fotograferà lo stato patrimoniale attuale della lega.</p>
    <table style="border-collapse:collapse;width:100%;font-size:.84rem;">
      <thead><tr style="background:#f0f9ff;"><th style="padding:4px 10px;text-align:left;">Presidente</th><th style="text-align:right;">Patrimonio</th><th style="text-align:right;">Crediti</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

async function _previewFineStagioneStep2() {
  try {
    const ctx = await fineStagione._buildCtx();
    const { cap, decisioni } = await fineStagione._planStep2(prisma, ctx);
    const approved = decisioni.filter(d => d.verdetto === 'APPROVED');
    const rejected = decisioni.filter(d => d.verdetto === 'REJECTED');
    const rowsA = approved.map(d => `<tr><td style="padding:4px 10px;">${_esc(d.giocatoreNome)}</td><td style="padding:4px 10px;">${_esc(d.teamNome)}</td><td style="padding:4px 10px;text-align:right">${_fmt(d.ingaggio)}</td><td style="padding:4px 10px;">${d.nuovaDurata}a</td></tr>`).join('');
    const rowsR = rejected.map(d => `<tr><td style="padding:4px 10px;color:#dc2626;">${_esc(d.giocatoreNome)}</td><td style="padding:4px 10px;">${_esc(d.teamNome)}</td><td style="padding:4px 10px;text-align:right;">${_fmt(d.ingaggio)}</td><td style="padding:4px 10px;color:#dc2626;">SVINCOLO</td></tr>`).join('');
    return `<p>Salary cap calcolato: <strong>${_fmt(cap)}</strong> — Stagione <strong>${ctx.stagioneOld}</strong></p>
      ${approved.length > 0 ? `<p>✅ <strong>${approved.length}</strong> rinnovi verranno approvati:</p>
      <table style="border-collapse:collapse;width:100%;font-size:.84rem;margin-bottom:12px;">
        <thead><tr style="background:#f0fdf4;"><th style="padding:4px 10px;text-align:left;">Giocatore</th><th>Team</th><th>Ingaggio</th><th>Durata</th></tr></thead>
        <tbody>${rowsA}</tbody>
      </table>` : '<p>Nessun rinnovo approvabile.</p>'}
      ${rejected.length > 0 ? `<p>❌ <strong>${rejected.length}</strong> rinnovi verranno bocciati e i giocatori svincolati:</p>
      <table style="border-collapse:collapse;width:100%;font-size:.84rem;">
        <thead><tr style="background:#fef2f2;"><th style="padding:4px 10px;text-align:left;">Giocatore</th><th>Team</th><th>Ingaggio richiesto</th><th>Esito</th></tr></thead>
        <tbody>${rowsR}</tbody>
      </table>` : ''}`;
  } catch (e) {
    return `<p style="color:#dc2626;">Errore nella generazione della preview: ${_esc(e.message)}</p>`;
  }
}

async function _previewFineStagioneRollover() {
  try {
    const ctx = await fineStagione._buildCtx();
    const [step3, step4] = await Promise.all([
      fineStagione._planStep3(prisma, ctx),
      fineStagione._planStep4(prisma, ctx),
    ]);
    const svincoli = step3.candidati;
    const rinnovi  = step4.rinnovi;
    const rowsSv = svincoli.slice(0, 15).map(c =>
      `<tr><td style="padding:4px 10px;">${_esc(c.giocatoreNome)}</td><td style="padding:4px 10px;">${_esc(c.teamNome)}</td><td style="padding:4px 10px;text-align:right;">${_fmt(c.quotValore)}</td><td style="padding:4px 10px;font-size:.78rem;color:#6b7280;">${c.motivo}</td></tr>`
    ).join('');
    const rowsRn = rinnovi.slice(0, 15).map(r =>
      `<tr><td style="padding:4px 10px;">${_esc(r.giocatoreNome)}</td><td style="padding:4px 10px;">${_esc(r.teamNome)}</td><td style="padding:4px 10px;text-align:right;">${_fmt(r.ingaggio)}</td><td style="padding:4px 10px;">${r.nuovaDurata}a → ${r.dataFine}</td></tr>`
    ).join('');
    const appUrl = (process.env.APP_URL || 'https://legamanageriale.it').replace(/\/$/, '');
    return `<p>Stagione <strong>${ctx.stagioneOld}</strong> → <strong>${ctx.stagioneNew}</strong></p>
      <p>⚠️ Puoi bloccare l'esecuzione automatica da <a href="${appUrl}/admin/fine-stagione">Admin → Fine Stagione</a>.</p>
      ${svincoli.length > 0 ? `<h4 style="color:#dc2626;margin:12px 0 6px;">🗑️ Svincoli previsti: ${svincoli.length}${svincoli.length > 15 ? ' (primi 15)' : ''}</h4>
      <table style="border-collapse:collapse;width:100%;font-size:.84rem;margin-bottom:12px;">
        <thead><tr style="background:#fef2f2;"><th style="padding:4px 10px;text-align:left;">Giocatore</th><th>Team</th><th>Rimborso</th><th>Motivo</th></tr></thead>
        <tbody>${rowsSv}</tbody>
      </table>` : '<p>✅ Nessuno svincolo previsto.</p>'}
      ${rinnovi.length > 0 ? `<h4 style="color:#16a34a;margin:12px 0 6px;">🔄 Rinnovi previsti: ${rinnovi.length}${rinnovi.length > 15 ? ' (primi 15)' : ''}</h4>
      <table style="border-collapse:collapse;width:100%;font-size:.84rem;">
        <thead><tr style="background:#f0fdf4;"><th style="padding:4px 10px;text-align:left;">Giocatore</th><th>Team</th><th>Nuovo ingaggio</th><th>Durata / Scadenza</th></tr></thead>
        <tbody>${rowsRn}</tbody>
      </table>` : ''}`;
  } catch (e) {
    return `<p style="color:#dc2626;">Errore nella generazione della preview: ${_esc(e.message)}</p>`;
  }
}

async function _previewStep2B() {
  try {
    const ctx = await fineStagione._buildCtx();
    const { candidati, perTeam } = await fineStagione._planStep2B(prisma, ctx);
    const totale = candidati.reduce((s, c) => s + c.stipendioAddebito, 0);
    const riallineati = candidati.filter(c => c.riallineamentoInvernale).length;
    const rows = perTeam.map(t =>
      `<tr><td style="padding:4px 10px;">${_esc(t.teamNome)}</td><td style="padding:4px 10px;text-align:right;">${t.contratti}</td><td style="padding:4px 10px;text-align:right;">${_fmt(t.totaleAddebito)}</td>${t.riallineati > 0 ? `<td style="padding:4px 10px;color:#d97706;">${t.riallineati} riallineati</td>` : '<td style="padding:4px 10px;color:#6b7280;">—</td>'}</tr>`
    ).join('');
    return `<p>Verranno addebitati gli stipendi annuali di <strong>${candidati.length}</strong> contratti (${riallineati} con riallineamento invernale 5%→10%).</p>
      <p>Totale addebiti: <strong>${_fmt(totale)}</strong></p>
      <table style="border-collapse:collapse;width:100%;font-size:.84rem;">
        <thead><tr style="background:#fef3c7;"><th style="padding:4px 10px;text-align:left;">Team</th><th>Contratti</th><th>Addebito totale</th><th>Note</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>`;
  } catch (e) {
    return `<p style="color:#dc2626;">Errore nella generazione della preview: ${_esc(e.message)}</p>`;
  }
}

// ── Logica principale ──────────────────────────────────────────────────────

async function _run() {
  try {
    const oggi   = new Date();
    const domani = new Date(oggi);
    domani.setDate(oggi.getDate() + 1);

    const ddDomani = domani.getDate();    // 1-31
    const mmDomani = domani.getMonth() + 1; // 1-12
    const dwDomani = domani.getDay();     // 0=dom, 1=lun, ... 6=sab

    const sezioni = [];

    // ── 1. Sync TM (cron ogni giorno alle 03:00: esegue solo se la cadenza scaduta) ───
    // Cadenza: ogni `sync_tm_giorni_mercato` gg in finestra di mercato (default 1),
    // ogni `sync_tm_giorni_fuori` gg fuori finestra (default 4).
    {
      const params = await parametriService.getAll();
      if (params['sync_tm_auto_enabled'] !== 'false' && params['sync_tm_auto_enabled'] !== '0') {
        const stato = await syncTmCadence.getStato(domani);
        if (stato.esegui) {
          const html = await _previewSyncTM();
          sezioni.push({
            titolo: `🔄 Sync Transfermarkt (domani ore 03:00 · ogni ${stato.cadenzaGiorni} gg — ${stato.finestreEtichetta})`,
            ora: '03:00',
            html,
          });
        }
      }
    }

    // ── 2. Svincoli inattivi alert (mercoledì → preview martedì, dwDomani=3) ─
    if (dwDomani === 3) {
      const html = await _previewSvincoliAlert();
      sezioni.push({ titolo: '⚠️ Notifica svincoli inattivi (domani ore 10:00)', ora: '10:00', html });
    }

    // ── 3. Riepilogo P2P (lunedì → preview domenica, dwDomani=1) ───────────
    if (dwDomani === 1) {
      const html = await _previewP2P();
      sezioni.push({ titolo: '📊 Riepilogo mercato P2P (domani ore 08:00)', ora: '08:00', html });
    }

    // ── 4. Snapshot settimanale (domenica 23:00 → preview sabato, dwDomani=0) ─
    if (dwDomani === 0) {
      const html = await _previewSnapshotSettimanale();
      sezioni.push({ titolo: '📸 Snapshot finanziario settimanale (domani ore 23:00)', ora: '23:00', html });
    }

    // ── 5. Fine stagione Step 2 (30 giugno 05:00 → preview 29 giugno) ──────
    if (ddDomani === 30 && mmDomani === 6) {
      const html = await _previewFineStagioneStep2();
      sezioni.push({ titolo: '🗓️ Fine Stagione — Decisione rinnovi Step 2 (domani 30 giugno ore 05:00)', ora: '05:00', html, highlight: true });
    }

    // ── 6. Fine stagione Rollover (1° luglio 02:00 → preview 30 giugno) ────
    if (ddDomani === 1 && mmDomani === 7) {
      const html = await _previewFineStagioneRollover();
      sezioni.push({ titolo: '🏁 Fine Stagione — Rollover step 3+4 (domani 1° luglio ore 02:00)', ora: '02:00', html, highlight: true });
    }

    // ── 7. Step 2B stipendi (1° luglio 03:00 → preview 30 giugno) ───────────
    // (schedulato ma disabilitato — incluso se il cron sarà ri-abilitato)
    if (ddDomani === 1 && mmDomani === 7) {
      const params = await parametriService.getAll();
      // Includi solo se esplicitamente abilitato (non il default)
      if (params['step2b_cron_enabled'] === 'true') {
        const html = await _previewStep2B();
        sezioni.push({ titolo: '💸 Step 2B — Stipendi pluriennali (domani 1° luglio ore 03:00)', ora: '03:00', html, highlight: true });
      }
    }

    // ── 8. Esuberi in scadenza: avvisa se ci sono richieste PENDING da > 5 giorni ─
    const cinqueGiorni = new Date(oggi.getTime() - 5 * 24 * 60 * 60 * 1000);
    const esuberiUrgenti = await prisma.richiestaTaglio.findMany({
      where: { stato: 'PENDING', esuberoScadenzaAt: { not: null }, createdAt: { lte: cinqueGiorni } },
      include: {
        giocatore: { select: { nome: true, ruolo: true } },
        fantaTeam: { select: { nome: true } },
      },
    });
    if (esuberiUrgenti.length > 0) {
      const rows = esuberiUrgenti.map(r =>
        `<tr><td style="padding:5px 10px;">${_esc(r.giocatore.nome)}</td><td style="padding:5px 10px;">${r.giocatore.ruolo}</td><td style="padding:5px 10px;">${_esc(r.fantaTeam.nome)}</td><td style="padding:5px 10px;color:#dc2626;">${new Date(r.esuberoScadenzaAt).toLocaleDateString('it-IT')}</td></tr>`
      ).join('');
      sezioni.push({
        titolo:    `⚠️ Esuberi in scadenza — ${esuberiUrgenti.length} richiesta/e da approvare entro 2 giorni`,
        ora:       'oggi',
        highlight: true,
        html: `<p>Le seguenti richieste di taglio per esubero scadono a breve e richiedono approvazione:</p>
          <table style="border-collapse:collapse;width:100%;font-size:.85rem;">
            <thead><tr style="background:#fef2f2;"><th style="padding:5px 10px;text-align:left;">Giocatore</th><th>R.</th><th>Team</th><th>Scadenza</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
          <p style="margin-top:8px;"><a href="${process.env.FRONTEND_BASE_URL || 'http://localhost:3000'}/admin/richieste-taglio">Vai alle richieste →</a></p>`,
      });
    }

    // Nessuna attività significativa domani → non inviare email
    if (sezioni.length === 0) return;

    // ── Costruisce email ───────────────────────────────────────────────────
    const dataStrDomani = domani.toLocaleDateString('it-IT', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' });

    const blocchi = sezioni.map(s => `
      <div style="margin-bottom:24px;border:1.5px solid ${s.highlight ? '#f59e0b' : '#e5e7eb'};border-radius:10px;overflow:hidden;">
        <div style="background:${s.highlight ? '#fef3c7' : '#f8fafc'};padding:10px 16px;font-weight:800;font-size:.95rem;color:${s.highlight ? '#92400e' : '#374151'};">
          ${_esc(s.titolo)}
        </div>
        <div style="padding:14px 16px;font-size:.88rem;line-height:1.6;">
          ${s.html}
        </div>
      </div>
    `).join('');

    const html = `
      <p>Riepilogo delle <strong>${sezioni.length}</strong> attività programmate per <strong>${dataStrDomani}</strong>:</p>
      ${blocchi}
      <p style="font-size:.8rem;color:#6b7280;margin-top:20px;">
        Questa email viene inviata ogni giorno alle 09:00 solo quando ci sono attività significative previste per il giorno successivo.
      </p>
    `;

    const subject = `📅 Anteprima attività di domani — ${domani.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' })} (${sezioni.length} job${sezioni.length > 1 ? '' : ''})`;

    await sendEmailTo(REPORT_EMAIL, subject, html);
    console.log(`[anteprima-giornaliera] Email inviata per ${sezioni.length} attività di domani`);

  } catch (err) {
    console.error('[anteprima-giornaliera] Errore:', err.message);
  }
}

function scheduleAnteprimaGiornaliera() {
  const cronManager = require('../lib/cron-manager');
  cronManager.schedule('anteprima-giornaliera', '0 9 * * *', 'Anteprima Giornaliera', 'Email admin alle 09:00 con attività previste per il giorno', _run);
  console.log('[anteprima-giornaliera] Job registrato (ogni giorno alle 09:00, Europe/Rome)');
}

module.exports = { scheduleAnteprimaGiornaliera };
