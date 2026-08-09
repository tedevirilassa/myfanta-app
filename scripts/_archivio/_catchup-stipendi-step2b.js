// scripts/_catchup-stipendi-step2b.js
// Catch-up manuale: addebita gli stipendi pluriennali (Step 2B) per i contratti
// Acquisto validi che coprono la stagione entrante ma NON sono ancora stati
// pagati nel batch principale (a causa del vecchio criterio annoFine > annoFineStagione,
// ora corretto in dataFine >= (meseInizio)-(annoFineStagione)).
//
// Uso:
//   node scripts/_catchup-stipendi-step2b.js            # dry-run (nessuna scrittura)
//   node scripts/_catchup-stipendi-step2b.js --apply    # esegue davvero
//
// Sicurezza:
// - Salta i contratti già pagati (via contesto.contrattoId nei movimenti
//   PAGAMENTO_STIPENDIO_PLURIENNALE degli ultimi 45gg).
// - Salta i contratti di proposte APPROVED (li gestisce Step 4).
// - Nessun riallineamento invernale (già applicato dal batch principale).
// - Emette 1 banner + 1 email aggregata per presidente (come il job Step 2B).

require("dotenv").config();
const prisma = require("../src/lib/prisma");
const parametriService = require("../src/services/parametri.service");
const { modificaCreditiTeam, CAUSALI } = require("../src/services/finanze.service");
const { createNotificaBanner } = require("../src/services/notifiche.service");
const { sendNotifEmail } = require("../src/services/email.service");

function stagioneCorrente(meseInizio) {
  const oggi = new Date();
  const mese = oggi.getMonth() + 1;
  const anno = mese >= meseInizio ? oggi.getFullYear() : oggi.getFullYear() - 1;
  return { stagione: `${anno}-${anno + 1}`, annoInizio: anno };
}

(async () => {
  const APPLY = process.argv.includes("--apply");
  console.log(`Modalità: ${APPLY ? "APPLY (esegue davvero)" : "DRY-RUN (nessuna scrittura)"}`);

  const params = await parametriService.getAll();
  const meseInizio = parseInt((params.stagione_inizio || "01-07").split("-")[1], 10) || 7;
  const sCorrente = stagioneCorrente(meseInizio);
  const stagioneOld = sCorrente.stagione;
  const annoFineStagione = sCorrente.annoInizio + 1;
  const sogliaMonthNum = annoFineStagione * 12 + meseInizio;

  console.log(`Stagione corrente: ${stagioneOld}  ·  soglia dataFine >= ${String(meseInizio).padStart(2,"0")}-${annoFineStagione}`);
  console.log("");

  // Enumerazione contratti candidati
  const contratti = await prisma.contratto.findMany({
    where: { valido: true, tipo: "Acquisto" },
    include: {
      giocatore: { select: { id: true, nome: true } },
      fantaTeam: { include: { user: { select: { id: true, nickname: true, email: true } } } },
    },
  });

  const approvedProposte = await prisma.propostaRinnovo.findMany({
    where: { status: "APPROVED" },
    select: { contrattoId: true },
  });
  const idsApproved = new Set(approvedProposte.map((p) => p.contrattoId));

  const lookback = new Date(); lookback.setDate(lookback.getDate() - 45);
  const movRecenti = await prisma.movimentoFinanziario.findMany({
    where: { causale: "PAGAMENTO_STIPENDIO_PLURIENNALE", createdAt: { gte: lookback } },
    select: { contesto: true },
  });
  const idsPagati = new Set();
  for (const m of movRecenti) {
    try {
      const c = JSON.parse(m.contesto || "{}");
      if (c.contrattoId) idsPagati.add(c.contrattoId);
    } catch { /* ignore */ }
  }

  const daPagare = [];
  const skipMotivi = { rinnovoApproved: 0, giaPagato: 0, dataFineKO: 0, sottoSoglia: 0, importoZero: 0 };

  for (const c of contratti) {
    if (idsApproved.has(c.id)) { skipMotivi.rinnovoApproved++; continue; }
    if (idsPagati.has(c.id))   { skipMotivi.giaPagato++;      continue; }
    if (!c.dataFine || !/^\d{2}-\d{4}$/.test(c.dataFine)) { skipMotivi.dataFineKO++; continue; }
    const [mmStr, yyyyStr] = c.dataFine.split("-");
    const dataFineMonthNum = parseInt(yyyyStr, 10) * 12 + parseInt(mmStr, 10);
    if (dataFineMonthNum < sogliaMonthNum) { skipMotivi.sottoSoglia++; continue; }
    const stip = c.importoOperazione ? Number(c.importoOperazione) : 0;
    if (stip <= 0) { skipMotivi.importoZero++; continue; }

    const presNome = c.fantaTeam.user ? (c.fantaTeam.user.nickname || c.fantaTeam.user.email) : null;
    daPagare.push({
      contrattoId: c.id,
      giocatoreId: c.giocatoreId,
      giocatoreNome: c.giocatore.nome,
      fantaTeamId: c.fantaTeamId,
      teamNome: c.fantaTeam.nome,
      userId: c.fantaTeam.user?.id ?? null,
      presNome,
      dataStipula: c.dataStipula,
      dataFine: c.dataFine,
      stipendio: stip,
    });
  }

  // Aggregazione per team
  const perTeam = new Map();
  for (const d of daPagare) {
    const k = d.fantaTeamId;
    if (!perTeam.has(k)) perTeam.set(k, {
      fantaTeamId: k, teamNome: d.teamNome, userId: d.userId, presNome: d.presNome,
      totale: 0, contratti: 0, dettagli: [],
    });
    const agg = perTeam.get(k);
    agg.totale = Math.round((agg.totale + d.stipendio) * 100) / 100;
    agg.contratti += 1;
    agg.dettagli.push(d);
  }

  const totale = Math.round(daPagare.reduce((s, d) => s + d.stipendio, 0) * 100) / 100;
  console.log(`Contratti candidati: ${contratti.length}`);
  console.log(`  esclusi (rinnovo APPROVED):  ${skipMotivi.rinnovoApproved}`);
  console.log(`  esclusi (già pagati):        ${skipMotivi.giaPagato}`);
  console.log(`  esclusi (dataFine KO/null):  ${skipMotivi.dataFineKO}`);
  console.log(`  esclusi (dataFine < soglia): ${skipMotivi.sottoSoglia}`);
  console.log(`  esclusi (importo = 0):       ${skipMotivi.importoZero}`);
  console.log(`  → DA ADDEBITARE:             ${daPagare.length}  (totale ${totale.toFixed(2)} M)`);
  console.log("");
  console.log(`Per-team (${perTeam.size} team coinvolti):`);
  for (const t of Array.from(perTeam.values()).sort((a, b) => b.totale - a.totale)) {
    console.log(`  ${t.teamNome.padEnd(24)}  ${t.contratti.toString().padStart(3)} contratti  -${t.totale.toFixed(2)} M`);
  }

  if (!APPLY) {
    console.log("");
    console.log("DRY-RUN completato. Rilancia con --apply per eseguire davvero.");
    await prisma.$disconnect();
    return;
  }

  if (daPagare.length === 0) {
    console.log("");
    console.log("Nessun contratto da addebitare, esco.");
    await prisma.$disconnect();
    return;
  }

  // Admin di sistema
  const admin = await prisma.user.findFirst({
    where: { role: "ADMIN" }, orderBy: { id: "asc" },
    select: { id: true, email: true },
  });
  if (!admin) throw new Error("Nessun user ADMIN trovato in DB.");
  const ADMIN_ID = admin.id;
  const batchId = `step2b-catchup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  console.log("");
  console.log(`Avvio APPLY  batchId=${batchId}  admin=${admin.email}`);

  // Snapshot SF per calcolare pre/post per team (per email aggregata)
  const sfSnapshotByTeam = new Map();
  for (const t of perTeam.keys()) {
    const sf = await prisma.situazioneFinanziaria.findFirst({ where: { fantaTeamId: t } });
    if (sf) sfSnapshotByTeam.set(t, { sfId: sf.id, creditiPre: Number(sf.crediti) });
  }

  const dettagliOk = [];
  await prisma.$transaction(async (tx) => {
    for (const item of daPagare) {
      // Trova SF
      let sf = await tx.situazioneFinanziaria.findFirst({ where: { fantaTeamId: item.fantaTeamId } });
      if (!sf && item.presNome) {
        sf = await tx.situazioneFinanziaria.findFirst({ where: { nomePresidente: item.presNome } });
      }
      if (!sf) throw new Error(`SF non trovata per team ${item.teamNome} (contratto #${item.contrattoId}).`);

      const mov = await modificaCreditiTeam(tx, {
        sfId: sf.id,
        fantaTeamId: item.fantaTeamId,
        deltaCrediti: -item.stipendio,
        deltaStipendi: 0,
        causale: CAUSALI.PAGAMENTO_STIPENDIO_PLURIENNALE,
        contesto: {
          batchId, step: "2B", source: "catchup-manual",
          contrattoId: item.contrattoId,
          giocatoreId: item.giocatoreId,
          giocatoreNome: item.giocatoreNome,
          riallineamento_invernale: false,
          stipendioAttuale: item.stipendio,
          stipendioAddebito: item.stipendio,
          dataStipula: item.dataStipula,
          dataFine: item.dataFine,
        },
        adminId: ADMIN_ID,
        checkCapienza: false,
        notify: false, // notifica aggregata custom sotto
      });
      dettagliOk.push({
        ...item,
        movimentoId: mov.movimento.id,
        creditiPre: mov.pre.crediti,
        creditiPost: mov.post.crediti,
      });
    }

    // Log batch
    await tx.log.create({
      data: {
        azione: "UPDATE", entita: "fine_stagione", entitaId: null,
        dettaglio: JSON.stringify({
          tipo: "fine-stagione-step2B-catchup-batch",
          batchId, stagioneOld,
          source: "catchup-manual",
          contratti: dettagliOk.length,
          totaleAddebito: Math.round(dettagliOk.reduce((s, d) => s + d.stipendio, 0) * 100) / 100,
          dataEsecuzione: new Date().toISOString(),
        }),
        adminId: ADMIN_ID,
      },
    });
  }, { timeout: 120_000 });

  console.log(`Addebiti applicati: ${dettagliOk.length}  totale=-${dettagliOk.reduce((s,d)=>s+d.stipendio,0).toFixed(2)}M`);

  // Aggrega dettagli finali per team per notifiche
  const finalPerTeam = new Map();
  for (const d of dettagliOk) {
    const k = d.fantaTeamId;
    if (!finalPerTeam.has(k)) {
      const snap = sfSnapshotByTeam.get(k);
      finalPerTeam.set(k, {
        fantaTeamId: k, teamNome: d.teamNome, userId: d.userId,
        addebito: 0, contratti: 0,
        creditiPre: snap ? snap.creditiPre : null,
        creditiPost: d.creditiPost, // aggiornato ad ogni item
      });
    }
    const agg = finalPerTeam.get(k);
    agg.addebito = Math.round((agg.addebito + d.stipendio) * 100) / 100;
    agg.contratti += 1;
    agg.creditiPost = d.creditiPost;
  }

  // Banner + email aggregata per presidente
  let sentMail = 0, sentBanner = 0;
  for (const [, agg] of finalPerTeam) {
    if (!agg.userId) continue;
    const preStr  = Number.isFinite(agg.creditiPre)  ? agg.creditiPre.toFixed(2)  : "?";
    const postStr = Number.isFinite(agg.creditiPost) ? agg.creditiPost.toFixed(2) : "?";
    const banner = `💸 Stipendi pluriennali (recupero, ${stagioneOld}): -${agg.addebito.toFixed(2)}M su ${agg.contratti} contratti · saldo ${preStr}M → ${postStr}M`;
    try { await createNotificaBanner(agg.userId, banner, "/fanta/movimenti"); sentBanner++; } catch { /* noop */ }
    const subject = `💸 Stipendi pluriennali ${stagioneOld} (recupero): -${agg.addebito.toFixed(2)}M`;
    const html = `
      <p>Ciao,</p>
      <p>A completamento del pagamento degli stipendi pluriennali per la stagione <strong>${stagioneOld}</strong>,
      sono stati addebitati gli importi relativi ai contratti in ultimo anno (dataFine 06-${annoFineStagione})
      inizialmente non processati.</p>
      <table style="border-collapse:collapse;font-size:.95rem;margin:10px 0;">
        <tr><td style="padding:4px 12px;color:#555;">Contratti addebitati</td><td style="padding:4px 12px;"><strong>${agg.contratti}</strong></td></tr>
        <tr><td style="padding:4px 12px;color:#555;">Importo totale</td><td style="padding:4px 12px;"><strong>-${agg.addebito.toFixed(2)} M</strong></td></tr>
        <tr><td style="padding:4px 12px;color:#555;">Saldo prima</td><td style="padding:4px 12px;">${preStr} M</td></tr>
        <tr><td style="padding:4px 12px;color:#555;">Saldo dopo</td><td style="padding:4px 12px;"><strong style="color:${(Number(agg.creditiPost) < 0) ? '#c62828' : '#2d6a4f'};">${postStr} M</strong></td></tr>
      </table>
      <p><a href="/fanta/movimenti" style="display:inline-block;padding:8px 14px;background:#2d6a4f;color:#fff;text-decoration:none;border-radius:6px;">Vai alla pagina movimenti</a></p>
    `;
    try { await sendNotifEmail(agg.userId, subject, html); sentMail++; } catch (e) { console.warn("mail KO", agg.teamNome, e.message); }
  }

  console.log(`Notifiche inviate: banner=${sentBanner}, email=${sentMail}`);
  console.log("Fatto.");
  await prisma.$disconnect();
})().catch(async (err) => {
  console.error(err);
  try { await prisma.$disconnect(); } catch { /* noop */ }
  process.exit(1);
});
