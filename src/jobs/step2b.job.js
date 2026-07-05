// src/jobs/step2b.job.js
// Job automatico Step 2B: pagamento stipendi pluriennali + riallineamento invernali.
// Trigger: cron "0 3 1 7 *" (1° luglio 03:00 Europe/Rome) + catch-up al boot.
// Idempotenza: parametro `stipendi_pluriennali_pagati_stagione` = stagioneOld.
// Blocco: se almeno un team andrebbe in crediti negativi → NON esegue,
//         notifica banner all'admin, richiede esecuzione manuale.
"use strict";

const cron = require("node-cron");
const prisma = require("../lib/prisma");
const parametriService = require("../services/parametri.service");
const { createNotificaBanner } = require("../services/notifiche.service");
const fineStagione = require("../controllers/fine-stagione.controller");

const PARAM_KEY = "stipendi_pluriennali_pagati_stagione";
const PARAM_DESC = "Stagione (formato YYYY-YYYY) per cui lo Step 2B (stipendi pluriennali + riallineamento invernali) è stato eseguito.";

// Guard contro esecuzioni concorrenti nello stesso processo.
let _running = false;

async function _getSysAdmin() {
  return prisma.user.findFirst({
    where: { role: "ADMIN" },
    orderBy: { id: "asc" },
    select: { id: true, email: true, nickname: true },
  });
}

async function _loadStatoParametro() {
  return prisma.parametro.findUnique({ where: { chiave: PARAM_KEY } });
}

// Recupera l'ultimo log batch per la stagione, se esiste.
async function _lastBatchLog(stagioneOld) {
  const logs = await prisma.log.findMany({
    where: { entita: "fine_stagione", rollbacked: false },
    orderBy: { id: "desc" },
    take: 50,
  });
  for (const l of logs) {
    try {
      const d = JSON.parse(l.dettaglio || "{}");
      if (d.tipo === "fine-stagione-step2B-stipendi-pluriennali-batch" && d.stagioneOld === stagioneOld) {
        return {
          batchId: d.batchId,
          contratti: d.contratti,
          riallineamentiInvernali: d.riallineamentiInvernali,
          totaleAddebito: d.totaleAddebito,
          warningsCapienza: d.warningsCapienza || [],
          source: d.source || "manuale",
          at: l.createdAt,
        };
      }
    } catch { /* ignore */ }
  }
  return null;
}

// Preview capienza: replica la logica di previewStep2B senza ExpressReq/Res.
async function _previewWarnings(ctx) {
  const { candidati, perTeam } = await fineStagione._planStep2B(prisma, ctx);
  const warnings = [];
  for (const t of perTeam) {
    let sf = await prisma.situazioneFinanziaria.findFirst({ where: { fantaTeamId: t.fantaTeamId } });
    if (!sf && t.presNome) {
      sf = await prisma.situazioneFinanziaria.findFirst({ where: { nomePresidente: t.presNome } });
    }
    if (!sf) continue;
    const creditiPre = Number(sf.crediti);
    const creditiPost = Math.round((creditiPre - t.totaleAddebito) * 100) / 100;
    if (creditiPost < 0) {
      warnings.push({
        fantaTeamId: t.fantaTeamId, teamNome: t.teamNome,
        creditiPre, totaleAddebito: t.totaleAddebito, creditiPost,
      });
    }
  }
  return { warnings, candidati, perTeam };
}

/**
 * Ritorna lo stato attuale per la stagione corrente:
 *   { stagione, meseInizio, alreadyRun, lastRunAt, lastBatch, prossimoTrigger }
 * Non modifica nulla.
 */
async function getStatus() {
  const ctx = await fineStagione._buildCtx();
  const param = await _loadStatoParametro();
  const alreadyRun = !!(param && param.valore === ctx.stagioneOld);
  const lastBatch = alreadyRun ? await _lastBatchLog(ctx.stagioneOld) : null;

  // Prossimo trigger = 1° luglio dell'anno di fine stagione, ore 03:00 locale
  const meseInizio = ctx.meseInizio;
  const oggi = new Date();
  let annoTrigger = oggi.getFullYear();
  const triggerCandidate = new Date(annoTrigger, meseInizio - 1, 1, 3, 0, 0);
  if (triggerCandidate <= oggi) annoTrigger += 1;
  const prossimoTrigger = new Date(annoTrigger, meseInizio - 1, 1, 3, 0, 0);

  return {
    stagione: ctx.stagioneOld,
    stagioneNew: ctx.stagioneNew,
    meseInizio,
    alreadyRun,
    lastRunAt: alreadyRun && param ? param.updatedAt : null,
    lastBatch,
    prossimoTrigger,
  };
}

/**
 * Esegue automaticamente lo Step 2B se non già fatto per la stagione corrente.
 * Opzioni:
 *   - source: string identificatore trigger ("cron-01-07", "boot-catchup", "http-manual", ...)
 *   - adminId: se fornito, usato come autore. Altrimenti primo user con role=ADMIN.
 *   - force: true → esegue anche se ci sono warning capienza. Default false.
 * Ritorna:
 *   { skipped: true, reason }
 *   { blocked: true, warningsCapienza, contrattiPrevisti }
 *   { ok: true, batchId, contratti, riallineamenti, warningsCapienza, dettagli }
 */
async function runAuto({ source = "cron", adminId = null, force = false } = {}) {
  if (_running) return { skipped: true, reason: "job già in esecuzione" };
  _running = true;
  try {
    const ctx = await fineStagione._buildCtx();

    // Guard mese: se non siamo ancora nel mese di inizio stagione, non fare nulla.
    const oggi = new Date();
    const meseOggi = oggi.getMonth() + 1;
    if (meseOggi < ctx.meseInizio) {
      return { skipped: true, reason: `mese_corrente=${meseOggi} < mese_inizio=${ctx.meseInizio}` };
    }

    // Idempotenza
    const param = await _loadStatoParametro();
    if (!force && param && param.valore === ctx.stagioneOld) {
      return { skipped: true, reason: "già eseguito per la stagione", stagione: ctx.stagioneOld };
    }

    // Admin autore
    let admin;
    if (adminId) {
      admin = await prisma.user.findUnique({ where: { id: adminId }, select: { id: true, email: true, nickname: true, role: true } });
    }
    if (!admin) admin = await _getSysAdmin();
    if (!admin) throw new Error("Nessun admin di sistema trovato (nessun User con role=ADMIN).");
    const ADMIN_ID = admin.id;

    // Preview: calcola warnings capienza
    const { warnings, candidati } = await _previewWarnings(ctx);

    if (warnings.length > 0 && !force) {
      const nomiTeam = warnings.map((w) => w.teamNome).join(", ");
      const msg = `⚠️ Step 2B (${ctx.stagioneOld}) BLOCCATO: ${warnings.length} team andrebbero in rosso (${nomiTeam}). Gestione manuale richiesta.`;
      await createNotificaBanner(ADMIN_ID, msg, "/admin/fine-stagione").catch(() => {});
      await prisma.log.create({
        data: {
          azione: "UPDATE", entita: "fine_stagione", entitaId: null,
          dettaglio: JSON.stringify({
            tipo: "fine-stagione-step2B-auto-blocked",
            source, stagione: ctx.stagioneOld,
            warningsCapienza: warnings,
            contrattiPrevisti: candidati.length,
            at: new Date().toISOString(),
          }),
          adminId: ADMIN_ID,
        },
      });
      return { blocked: true, warningsCapienza: warnings, contrattiPrevisti: candidati.length, stagione: ctx.stagioneOld };
    }

    // Esegue il core
    const result = await fineStagione._executeStep2BCore(ADMIN_ID, { source });

    // Aggiorna parametro idempotenza
    await prisma.parametro.upsert({
      where:  { chiave: PARAM_KEY },
      update: { valore: ctx.stagioneOld, descrizione: PARAM_DESC },
      create: { chiave: PARAM_KEY, valore: ctx.stagioneOld, descrizione: PARAM_DESC },
    });
    parametriService.invalidateCache?.();

    // Notifica admin
    const totale = Math.round(result.dettagli.reduce((s, d) => s + Number(d.stipendioAddebito || 0), 0) * 100) / 100;
    await createNotificaBanner(
      ADMIN_ID,
      `✅ Step 2B eseguito ${source === "cron-01-07" ? "automaticamente (cron 1/7)" : "in modalità automatica"}: ${result.contratti} contratti, ${totale.toFixed(2)}M addebitati.`,
      "/admin/fine-stagione"
    ).catch(() => {});

    // Notifica ogni presidente con il proprio riepilogo (aggregato per fantaTeamId).
    // Include importo totale, saldo pre e saldo post (banner + email).
    const perTeam = new Map();
    for (const d of result.dettagli) {
      const k = d.fantaTeamId;
      if (!k) continue;
      if (!perTeam.has(k)) {
        perTeam.set(k, {
          fantaTeamId: k, teamNome: d.teamNome, addebito: 0, contratti: 0, riallineati: 0,
          creditiPre: Number(d.creditiPre), // primo dettaglio del team → pre iniziale
          creditiPost: Number(d.creditiPost),
        });
      }
      const agg = perTeam.get(k);
      agg.addebito = Math.round((agg.addebito + Number(d.stipendioAddebito || 0)) * 100) / 100;
      agg.contratti += 1;
      if (d.riallineamentoInvernale) agg.riallineati += 1;
      // creditiPost dell'ultimo dettaglio del team = saldo finale
      agg.creditiPost = Number(d.creditiPost);
    }
    const teams = await prisma.fantaTeam.findMany({ include: { user: { select: { id: true } } } });
    const teamById = new Map(teams.map((t) => [t.id, t]));
    const { sendNotifEmail } = require("../services/email.service");
    for (const [fantaTeamId, agg] of perTeam) {
      const t = teamById.get(fantaTeamId);
      if (!t || !t.user) continue;
      const preStr  = Number.isFinite(agg.creditiPre)  ? agg.creditiPre.toFixed(2)  : "?";
      const postStr = Number.isFinite(agg.creditiPost) ? agg.creditiPost.toFixed(2) : "?";
      const extraRiall = agg.riallineati > 0 ? ` (${agg.riallineati} riallineati invernali)` : "";
      const banner = `💸 Stipendi pluriennali (Step 2B, ${ctx.stagioneOld}): -${agg.addebito.toFixed(2)}M su ${agg.contratti} contratti${extraRiall} · saldo ${preStr}M → ${postStr}M`;
      createNotificaBanner(t.user.id, banner, "/fanta/movimenti").catch(() => {});
      // Email
      const subject = `💸 Step 2B ${ctx.stagioneOld}: -${agg.addebito.toFixed(2)}M (saldo ${postStr}M)`;
      const html = `
        <p>Ciao,</p>
        <p>Sono stati addebitati automaticamente gli stipendi pluriennali (Step 2B) per la stagione <strong>${ctx.stagioneOld}</strong>.</p>
        <table style="border-collapse:collapse;font-size:.95rem;margin:10px 0;">
          <tr><td style="padding:4px 12px;color:#555;">Contratti addebitati</td><td style="padding:4px 12px;"><strong>${agg.contratti}</strong>${extraRiall}</td></tr>
          <tr><td style="padding:4px 12px;color:#555;">Importo totale</td><td style="padding:4px 12px;"><strong>-${agg.addebito.toFixed(2)} M</strong></td></tr>
          <tr><td style="padding:4px 12px;color:#555;">Saldo prima</td><td style="padding:4px 12px;">${preStr} M</td></tr>
          <tr><td style="padding:4px 12px;color:#555;">Saldo dopo</td><td style="padding:4px 12px;"><strong style="color:${(Number(agg.creditiPost) < 0) ? '#c62828' : '#2d6a4f'};">${postStr} M</strong></td></tr>
        </table>
        <p><a href="/fanta/movimenti" style="display:inline-block;padding:8px 14px;background:#2d6a4f;color:#fff;text-decoration:none;border-radius:6px;">Vai alla pagina movimenti</a></p>
      `;
      sendNotifEmail(t.user.id, subject, html).catch(() => {});
    }

    return {
      ok: true,
      stagione: ctx.stagioneOld,
      source,
      batchId: result.batchId,
      contratti: result.contratti,
      riallineamenti: result.riallineamenti,
      warningsCapienza: result.warningsCapienza,
    };
  } finally {
    _running = false;
  }
}

/**
 * Registra il cron 1° luglio 03:00 Europe/Rome.
 * NB: nessun catch-up automatico al boot — se il cron viene mancato
 * (server down il 1/7), l'admin deve avviare il job manualmente dal
 * Pannello ("▶ Esegui ora (auto)"). Questo è intenzionale per evitare
 * addebiti a sorpresa dopo un restart.
 * Chiamare una sola volta all'avvio del server.
 */
function scheduleCron() {
  // 03:00 del 1° luglio ogni anno, timezone Europe/Rome
  cron.schedule("0 3 1 7 *", () => {
    console.log("[step2b-cron] Trigger scheduled 1/7 03:00");
    runAuto({ source: "cron-01-07" })
      .then((r) => console.log("[step2b-cron] result:", JSON.stringify(r)))
      .catch((e) => console.error("[step2b-cron] errore:", e && e.message ? e.message : e));
  }, { timezone: "Europe/Rome" });

  console.log("✅ Scheduler Step 2B registrato (cron 0 3 1 7 * Europe/Rome, senza catch-up al boot)");
}

module.exports = { runAuto, getStatus, scheduleCron, PARAM_KEY };
