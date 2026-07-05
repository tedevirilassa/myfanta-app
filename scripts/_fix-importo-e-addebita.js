// scripts/_fix-importo-e-addebita.js
// Fix + catch-up per gli 8 contratti Acquisto validi con importoOperazione null/0:
//   1. Imposta importoOperazione = valoreGiocatore × 0.10 (arrotondato a 2 decimali)
//   2. Addebita lo stipendio come PAGAMENTO_STIPENDIO_PLURIENNALE
//   3. Log dedicato (fix-importo-operazione + step2B-catchup-importo0)
//   4. Notifica aggregata per presidente (1 banner + 1 email per team)
//
// Uso:
//   node scripts/_fix-importo-e-addebita.js            # dry-run
//   node scripts/_fix-importo-e-addebita.js --apply    # esegue

require("dotenv").config();
const prisma = require("../src/lib/prisma");
const parametriService = require("../src/services/parametri.service");
const { modificaCreditiTeam, CAUSALI } = require("../src/services/finanze.service");
const { createNotificaBanner } = require("../src/services/notifiche.service");
const { sendNotifEmail } = require("../src/services/email.service");

function round2(n) { return Math.round(n * 100) / 100; }

function stagioneCorrente(meseInizio) {
  const oggi = new Date();
  const mese = oggi.getMonth() + 1;
  const anno = mese >= meseInizio ? oggi.getFullYear() : oggi.getFullYear() - 1;
  return { stagione: `${anno}-${anno + 1}`, annoInizio: anno };
}

(async () => {
  const APPLY = process.argv.includes("--apply");
  console.log(`Modalità: ${APPLY ? "APPLY" : "DRY-RUN"}`);

  const params = await parametriService.getAll();
  const meseInizio = parseInt((params.stagione_inizio || "01-07").split("-")[1], 10) || 7;
  const pct = parseFloat(params.stipendio_percentuale || "0.10");
  const sCorrente = stagioneCorrente(meseInizio);
  const stagioneOld = sCorrente.stagione;
  const annoFineStagione = sCorrente.annoInizio + 1;
  const sogliaMonthNum = annoFineStagione * 12 + meseInizio;

  console.log(`Stagione: ${stagioneOld}  ·  pct stipendio: ${(pct*100).toFixed(0)}%  ·  soglia dataFine >= ${String(meseInizio).padStart(2,"0")}-${annoFineStagione}`);
  console.log("");

  const contratti = await prisma.contratto.findMany({
    where: {
      valido: true,
      tipo: "Acquisto",
      OR: [{ importoOperazione: null }, { importoOperazione: 0 }],
    },
    include: {
      giocatore: { select: { id: true, nome: true } },
      fantaTeam: { include: { user: { select: { id: true, nickname: true, email: true } } } },
    },
    orderBy: { id: "asc" },
  });

  // Filtra quelli sopra la soglia dataFine e con valoreGiocatore valorizzato
  const daProcessare = [];
  const scartati = [];
  for (const c of contratti) {
    if (!c.dataFine || !/^\d{2}-\d{4}$/.test(c.dataFine)) { scartati.push({ c, motivo: "dataFine KO" }); continue; }
    const [mmStr, yyyyStr] = c.dataFine.split("-");
    if (parseInt(yyyyStr,10)*12 + parseInt(mmStr,10) < sogliaMonthNum) { scartati.push({ c, motivo: "dataFine < soglia" }); continue; }
    const val = c.valoreGiocatore != null ? Number(c.valoreGiocatore) : null;
    if (!val || val <= 0) { scartati.push({ c, motivo: "valoreGiocatore mancante" }); continue; }
    const stip = round2(val * pct);
    if (stip <= 0) { scartati.push({ c, motivo: "stipendio calcolato = 0" }); continue; }
    daProcessare.push({
      contrattoId: c.id,
      giocatoreId: c.giocatoreId,
      giocatoreNome: c.giocatore.nome,
      fantaTeamId: c.fantaTeamId,
      teamNome: c.fantaTeam.nome,
      userId: c.fantaTeam.user?.id ?? null,
      presNome: c.fantaTeam.user ? (c.fantaTeam.user.nickname || c.fantaTeam.user.email) : null,
      dataStipula: c.dataStipula,
      dataFine: c.dataFine,
      valoreGiocatore: val,
      importoOperazionePre: c.importoOperazione == null ? null : Number(c.importoOperazione),
      importoOperazioneNuovo: stip,
    });
  }

  console.log(`Candidati totali: ${contratti.length}`);
  console.log(`  da processare: ${daProcessare.length}`);
  console.log(`  scartati:      ${scartati.length}`);
  for (const s of scartati) console.log(`    #${s.c.id} ${s.c.giocatore.nome} → ${s.motivo}`);
  console.log("");
  console.log("ID    | Giocatore              | Team                 | valore | stip nuovo | importoOp pre");
  for (const d of daProcessare) {
    console.log(`#${String(d.contrattoId).padEnd(4)}| ${d.giocatoreNome.padEnd(23)}| ${d.teamNome.padEnd(21)}| ${d.valoreGiocatore.toFixed(2).padStart(6)} | ${d.importoOperazioneNuovo.toFixed(2).padStart(10)} | ${d.importoOperazionePre === null ? "null" : d.importoOperazionePre.toFixed(2)}`);
  }
  const totale = round2(daProcessare.reduce((s,d)=>s+d.importoOperazioneNuovo, 0));
  console.log(`Totale addebito: ${totale.toFixed(2)} M`);

  // Aggrega per team
  const perTeamPreview = new Map();
  for (const d of daProcessare) {
    if (!perTeamPreview.has(d.fantaTeamId)) perTeamPreview.set(d.fantaTeamId, { teamNome: d.teamNome, totale: 0, count: 0 });
    const a = perTeamPreview.get(d.fantaTeamId);
    a.totale = round2(a.totale + d.importoOperazioneNuovo);
    a.count += 1;
  }
  console.log("");
  console.log(`Team coinvolti: ${perTeamPreview.size}`);
  for (const [, t] of perTeamPreview) console.log(`  ${t.teamNome.padEnd(24)} ${t.count} contratti  -${t.totale.toFixed(2)} M`);

  if (!APPLY) {
    console.log("");
    console.log("DRY-RUN completato. Rilancia con --apply per eseguire.");
    await prisma.$disconnect();
    return;
  }

  if (daProcessare.length === 0) { console.log("Nulla da fare."); await prisma.$disconnect(); return; }

  const admin = await prisma.user.findFirst({ where: { role: "ADMIN" }, orderBy: { id: "asc" }, select: { id: true, email: true } });
  if (!admin) throw new Error("Nessun user ADMIN in DB.");
  const ADMIN_ID = admin.id;
  const batchId = `step2b-fix-importo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  console.log("");
  console.log(`Avvio APPLY  batchId=${batchId}  admin=${admin.email}`);

  // Snapshot SF per credit pre per team (per notifica)
  const sfPreByTeam = new Map();
  for (const t of perTeamPreview.keys()) {
    const sf = await prisma.situazioneFinanziaria.findFirst({ where: { fantaTeamId: t } });
    if (sf) sfPreByTeam.set(t, Number(sf.crediti));
  }

  const dettagliOk = [];
  await prisma.$transaction(async (tx) => {
    for (const item of daProcessare) {
      // 1) Fix importoOperazione
      await tx.contratto.update({
        where: { id: item.contrattoId },
        data:  { importoOperazione: item.importoOperazioneNuovo },
      });
      await tx.log.create({
        data: {
          azione: "UPDATE", entita: "contratto", entitaId: item.contrattoId,
          dettaglio: JSON.stringify({
            tipo: "fix-importo-operazione",
            batchId, stagioneOld,
            motivo: "importoOperazione null/0 su contratto Acquisto valido; calcolato come valoreGiocatore × " + pct,
            prima: { importoOperazione: item.importoOperazionePre },
            dopo:  { importoOperazione: item.importoOperazioneNuovo },
            valoreGiocatore: item.valoreGiocatore,
            giocatoreId: item.giocatoreId, giocatoreNome: item.giocatoreNome,
            fantaTeamId: item.fantaTeamId, teamNome: item.teamNome,
          }),
          adminId: ADMIN_ID,
        },
      });

      // 2) Trova SF e addebita
      let sf = await tx.situazioneFinanziaria.findFirst({ where: { fantaTeamId: item.fantaTeamId } });
      if (!sf && item.presNome) {
        sf = await tx.situazioneFinanziaria.findFirst({ where: { nomePresidente: item.presNome } });
      }
      if (!sf) throw new Error(`SF non trovata per team ${item.teamNome} (contratto #${item.contrattoId}).`);

      const mov = await modificaCreditiTeam(tx, {
        sfId: sf.id,
        fantaTeamId: item.fantaTeamId,
        deltaCrediti: -item.importoOperazioneNuovo,
        deltaStipendi: 0,
        causale: CAUSALI.PAGAMENTO_STIPENDIO_PLURIENNALE,
        contesto: {
          batchId, step: "2B", source: "catchup-fix-importo",
          contrattoId: item.contrattoId,
          giocatoreId: item.giocatoreId,
          giocatoreNome: item.giocatoreNome,
          importoOperazionePre: item.importoOperazionePre,
          stipendioAttuale: item.importoOperazioneNuovo,
          stipendioAddebito: item.importoOperazioneNuovo,
          dataStipula: item.dataStipula,
          dataFine: item.dataFine,
          note: "Fix importoOperazione null/0 + addebito stipendio pluriennale",
        },
        adminId: ADMIN_ID,
        checkCapienza: false,
        notify: false,
      });
      dettagliOk.push({ ...item, movimentoId: mov.movimento.id, creditiPre: mov.pre.crediti, creditiPost: mov.post.crediti });
    }

    await tx.log.create({
      data: {
        azione: "UPDATE", entita: "fine_stagione", entitaId: null,
        dettaglio: JSON.stringify({
          tipo: "fine-stagione-step2B-catchup-fix-importo",
          batchId, stagioneOld,
          contratti: dettagliOk.length,
          totaleAddebito: round2(dettagliOk.reduce((s,d)=>s+d.importoOperazioneNuovo,0)),
          dataEsecuzione: new Date().toISOString(),
        }),
        adminId: ADMIN_ID,
      },
    });
  }, { timeout: 60_000 });

  console.log(`OK: ${dettagliOk.length} contratti fixati + addebitati.`);

  // Notifiche aggregate per team
  const finalPerTeam = new Map();
  for (const d of dettagliOk) {
    const k = d.fantaTeamId;
    if (!finalPerTeam.has(k)) {
      finalPerTeam.set(k, {
        fantaTeamId: k, teamNome: d.teamNome, userId: d.userId,
        addebito: 0, contratti: 0,
        creditiPre: sfPreByTeam.get(k) ?? null,
        creditiPost: d.creditiPost,
        listaGiocatori: [],
      });
    }
    const a = finalPerTeam.get(k);
    a.addebito = round2(a.addebito + d.importoOperazioneNuovo);
    a.contratti += 1;
    a.creditiPost = d.creditiPost;
    a.listaGiocatori.push({ nome: d.giocatoreNome, valore: d.valoreGiocatore, stip: d.importoOperazioneNuovo });
  }

  let sBanner = 0, sMail = 0;
  for (const [, agg] of finalPerTeam) {
    if (!agg.userId) continue;
    const preStr  = Number.isFinite(agg.creditiPre)  ? agg.creditiPre.toFixed(2)  : "?";
    const postStr = Number.isFinite(agg.creditiPost) ? agg.creditiPost.toFixed(2) : "?";
    const banner = `💸 Stipendi pluriennali (fix contratti senza importo, ${stagioneOld}): -${agg.addebito.toFixed(2)}M su ${agg.contratti} contratti · saldo ${preStr}M → ${postStr}M`;
    try { await createNotificaBanner(agg.userId, banner, "/fanta/movimenti"); sBanner++; } catch { /* noop */ }
    const rows = agg.listaGiocatori.map(g => `<tr><td style="padding:2px 8px;">${g.nome}</td><td style="padding:2px 8px;text-align:right;">${g.valore.toFixed(2)} M</td><td style="padding:2px 8px;text-align:right;"><strong>-${g.stip.toFixed(2)} M</strong></td></tr>`).join("");
    const html = `
      <p>Ciao,</p>
      <p>Su ${agg.contratti} tuo/tuoi contratto/i Acquisto validi il campo <em>importoOperazione</em> risultava non valorizzato.
      Ho impostato lo stipendio pari al <strong>10% del valore del giocatore</strong> e addebitato l'importo per la stagione <strong>${stagioneOld}</strong>.</p>
      <table style="border-collapse:collapse;font-size:.95rem;margin:10px 0;border:1px solid #ddd;">
        <tr style="background:#f3f3f3;"><th style="padding:4px 8px;text-align:left;">Giocatore</th><th style="padding:4px 8px;text-align:right;">Valore</th><th style="padding:4px 8px;text-align:right;">Stipendio</th></tr>
        ${rows}
        <tr style="background:#fafafa;"><td colspan="2" style="padding:4px 8px;text-align:right;"><strong>Totale</strong></td><td style="padding:4px 8px;text-align:right;"><strong>-${agg.addebito.toFixed(2)} M</strong></td></tr>
      </table>
      <table style="border-collapse:collapse;font-size:.95rem;margin:10px 0;">
        <tr><td style="padding:4px 12px;color:#555;">Saldo prima</td><td style="padding:4px 12px;">${preStr} M</td></tr>
        <tr><td style="padding:4px 12px;color:#555;">Saldo dopo</td><td style="padding:4px 12px;"><strong style="color:${(Number(agg.creditiPost) < 0) ? '#c62828' : '#2d6a4f'};">${postStr} M</strong></td></tr>
      </table>
      <p><a href="/fanta/movimenti" style="display:inline-block;padding:8px 14px;background:#2d6a4f;color:#fff;text-decoration:none;border-radius:6px;">Vai alla pagina movimenti</a></p>
    `;
    const subject = `💸 Stipendi ${stagioneOld} (fix contratti senza importo): -${agg.addebito.toFixed(2)}M`;
    try { await sendNotifEmail(agg.userId, subject, html); sMail++; } catch (e) { console.warn("mail KO", agg.teamNome, e.message); }
  }

  console.log(`Notifiche inviate: banner=${sBanner}, email=${sMail}`);
  console.log("Fatto.");
  await prisma.$disconnect();
})().catch(async (err) => {
  console.error(err);
  try { await prisma.$disconnect(); } catch { /* noop */ }
  process.exit(1);
});
