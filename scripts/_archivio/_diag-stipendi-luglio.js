// scripts/_diag-stipendi-luglio.js
// Diagnostica: perché nella lista movimenti compaiono solo alcuni stipendi
// annuali (PAGAMENTO_STIPENDIO_PLURIENNALE) e non tutti.
//
// Output:
//   1. Parametro stipendi_pluriennali_pagati_stagione (guard idempotenza)
//   2. Ultimo batch Step 2B (log entita=fine_stagione tipo step2B)
//   3. Numero movimenti PAGAMENTO_STIPENDIO_PLURIENNALE (con date range)
//   4. Contratti Acquisto validi CHE DOVREBBERO ESSERE STATI ADDEBITATI ma non lo sono stati
//      (dataFine > annoFineStagione, importoOperazione > 0, non nella lista pagati)

require('dotenv').config();
const prisma = require('../src/lib/prisma');

function stagioneCorrente() {
  const oggi = new Date();
  const mese = oggi.getMonth() + 1;
  const anno = mese >= 7 ? oggi.getFullYear() : oggi.getFullYear() - 1;
  return { stagione: `${anno}-${anno + 1}`, annoFineStagione: anno + 1 };
}

(async () => {
  try {
    const { stagione, annoFineStagione } = stagioneCorrente();
    console.log(`Data odierna: ${new Date().toISOString().substring(0,10)} → stagione corrente = ${stagione}, annoFineStagione = ${annoFineStagione}`);
    console.log('');

    // ── 1) Parametro idempotenza ────────────────────────────────────────────
    const paramFlag = await prisma.parametro.findFirst({
      where: { chiave: 'stipendi_pluriennali_pagati_stagione' },
    });
    console.log('── 1) Guard idempotenza ──');
    console.log(`   parametro "stipendi_pluriennali_pagati_stagione" = ${paramFlag ? `"${paramFlag.valore}"` : '<non impostato>'}`);
    console.log(`   → Step 2B ${paramFlag ? 'RISULTA GIÀ ESEGUITO per stagione ' + paramFlag.valore : 'MAI eseguito o parametro non salvato'}`);
    console.log('');

    // ── 2) Ultimo batch Step 2B ─────────────────────────────────────────────
    const logsBatch = await prisma.log.findMany({
      where: { entita: 'fine_stagione' },
      orderBy: { id: 'desc' },
      take: 30,
    });
    console.log('── 2) Ultimi log fine_stagione (30 più recenti) ──');
    let batchStep2B = null;
    for (const l of logsBatch) {
      let det = {}; try { det = JSON.parse(l.dettaglio || '{}'); } catch {}
      const tipo = det.tipo || '?';
      const batchId = det.batchId || '';
      console.log(`   #${l.id.toString().padStart(6)} ${l.createdAt.toISOString().substring(0,19)}  ${tipo.padEnd(60)} batchId=${batchId}`);
      if (!batchStep2B && (tipo.includes('step2B') || tipo.includes('step2b'))) batchStep2B = det;
    }
    console.log('');
    if (batchStep2B) {
      console.log('   Ultimo batch step2B:');
      console.log(`     contratti addebitati:     ${batchStep2B.contratti ?? '?'}`);
      console.log(`     riallineamenti invernali: ${batchStep2B.riallineamentiInvernali ?? '?'}`);
      console.log(`     totale addebito:          ${batchStep2B.totaleAddebito ?? '?'} M`);
      console.log(`     warnings capienza:        ${(batchStep2B.warningsCapienza || []).length}`);
      console.log(`     source:                   ${batchStep2B.source || '?'}`);
      console.log(`     stagione:                 ${batchStep2B.stagioneOld || '?'}`);
    }
    console.log('');

    // ── 3) Movimenti PAGAMENTO_STIPENDIO_PLURIENNALE ─────────────────────────
    const mov = await prisma.movimentoFinanziario.findMany({
      where: { causale: 'PAGAMENTO_STIPENDIO_PLURIENNALE' },
      orderBy: { id: 'desc' },
      take: 500,
    });
    console.log(`── 3) Movimenti PAGAMENTO_STIPENDIO_PLURIENNALE totali: ${mov.length} ──`);
    const perGiorno = new Map();
    for (const m of mov) {
      const g = m.createdAt.toISOString().substring(0, 10);
      perGiorno.set(g, (perGiorno.get(g) || 0) + 1);
    }
    for (const [g, n] of Array.from(perGiorno.entries()).sort().reverse().slice(0, 15)) {
      console.log(`   ${g}: ${n} movimenti`);
    }
    console.log('');

    // ── 4) Contratti che DOVREBBERO essere stati addebitati ma non lo sono ──
    // Criteri Step 2B:
    //   valido=true, tipo=Acquisto, dataFine formato MM-YYYY, anno > annoFineStagione,
    //   importoOperazione > 0.
    // Esclusi: contratti oggetto di rinnovo APPROVED per la stagione appena chiusa.
    const contrattiAttivi = await prisma.contratto.findMany({
      where: { valido: true, tipo: 'Acquisto' },
      include: {
        giocatore:  { select: { id: true, nome: true, valore: true, active: true } },
        fantaTeam:  { select: { id: true, nome: true } },
      },
    });

    // Set contratti già oggetto di movimento in questa stagione (via contesto batchId
    // dell'ultimo Step 2B, oppure via causale + range date recenti)
    let idsAddebitati = new Set();
    const lastMonth = new Date(); lastMonth.setDate(lastMonth.getDate() - 45);
    const movRecenti = await prisma.movimentoFinanziario.findMany({
      where: { causale: 'PAGAMENTO_STIPENDIO_PLURIENNALE', createdAt: { gte: lastMonth } },
      select: { id: true, contesto: true },
    });
    for (const m of movRecenti) {
      let ctx = {}; try { ctx = JSON.parse(m.contesto || '{}'); } catch {}
      if (ctx.contrattoId) idsAddebitati.add(ctx.contrattoId);
    }
    console.log(`── 4) Analisi contratti Acquisto validi ──`);
    console.log(`   Contratti Acquisto validi totali: ${contrattiAttivi.length}`);
    console.log(`   Contratti addebitati negli ultimi 45gg (via contesto.contrattoId): ${idsAddebitati.size}`);
    console.log('');

    const ok = [];
    const notEligible = { noDataFine: [], scaduto: [], nessunImporto: [], prestitoImpossible: 0 };
    const eligibleNotAddebitato = [];

    for (const c of contrattiAttivi) {
      // Criteri di eleggibilità Step 2B
      if (!c.dataFine || !/^\d{2}-\d{4}$/.test(c.dataFine)) {
        notEligible.noDataFine.push(c);
        continue;
      }
      const annoFine = parseInt(c.dataFine.split('-')[1], 10);
      if (annoFine <= annoFineStagione) {
        notEligible.scaduto.push(c);
        continue;
      }
      const stip = c.importoOperazione ? Number(c.importoOperazione) : 0;
      if (stip <= 0) {
        notEligible.nessunImporto.push(c);
        continue;
      }
      // Contratto eleggibile
      if (idsAddebitati.has(c.id)) ok.push(c);
      else eligibleNotAddebitato.push({ c, stip, annoFine });
    }

    console.log(`   Eleggibili addebitati (OK):                    ${ok.length}`);
    console.log(`   Eleggibili NON addebitati:                     ${eligibleNotAddebitato.length}   ⚠️`);
    console.log(`   Esclusi (dataFine null o formato KO):          ${notEligible.noDataFine.length}`);
    console.log(`   Esclusi (dataFine scade a fine stagione):      ${notEligible.scaduto.length}`);
    console.log(`   Esclusi (importoOperazione = 0):               ${notEligible.nessunImporto.length}`);
    console.log('');

    if (eligibleNotAddebitato.length) {
      console.log(`   Prima ${Math.min(20, eligibleNotAddebitato.length)} contratti eleggibili NON addebitati:`);
      for (const { c, stip, annoFine } of eligibleNotAddebitato.slice(0, 20)) {
        console.log(`     #${c.id}  ${c.giocatore.nome.padEnd(28)}  team=${(c.fantaTeam?.nome || '?').padEnd(20)}  stip=${stip.toFixed(2)}M  dataFine=${c.dataFine}  dataStipula=${c.dataStipula || '-'}`);
      }
    }

    if (notEligible.noDataFine.length) {
      console.log('');
      console.log(`   Prima 10 contratti ESCLUSI per dataFine mancante/malformata:`);
      for (const c of notEligible.noDataFine.slice(0, 10)) {
        console.log(`     #${c.id}  ${c.giocatore.nome.padEnd(28)}  team=${(c.fantaTeam?.nome || '?').padEnd(20)}  dataFine=${JSON.stringify(c.dataFine)}  importoOperazione=${c.importoOperazione}`);
      }
    }

    if (notEligible.nessunImporto.length) {
      console.log('');
      console.log(`   Prima 10 contratti ESCLUSI per importoOperazione = 0:`);
      for (const c of notEligible.nessunImporto.slice(0, 10)) {
        console.log(`     #${c.id}  ${c.giocatore.nome.padEnd(28)}  team=${(c.fantaTeam?.nome || '?').padEnd(20)}  dataFine=${c.dataFine}  importoOperazione=${c.importoOperazione}`);
      }
    }

  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
})();
