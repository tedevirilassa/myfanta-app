"use strict";
// scripts/_fix-stipendi-asta-oggi.js  (v2)
// Corregge TUTTI i danni causati dal commit asta del 2026-07-08 dove lo stipendio
// fu calcolato su prezzoAcquisto×10% anziché su valoreGiocatore×10%.
//
// Tre categorie di fix:
//   A) Contratti già creati con importoOperazione sbagliato
//      → aggiorna importoOperazione + SF + Log + Movimento
//   B) Muharemovic: SF caricata male (2.76) ma contratto già corretto (2.50)
//      → fix solo SF + Log + Movimento
//   C) Proposte PENDING con stipendio sbagliato (contratto non ancora creato)
//      → aggiorna proposta.stipendio + proposta.costoTotale + SF + Log + Movimento
//
// Uso:
//   node scripts/_fix-stipendi-asta-oggi.js           # DRY-RUN
//   node scripts/_fix-stipendi-asta-oggi.js --apply   # esegue davvero

require("dotenv").config();
const prisma = require("../src/lib/prisma");
const { sfRollbackSQL } = require("../src/services/log.service");

const APPLY    = process.argv.includes("--apply");
const ADMIN_ID = 2; // mrdownload@gmail.com (Danilo, admin)
const r2 = n => Math.round(n * 100) / 100;

// ── Dati derivati dal log 2026-07-08 07:59:41 ────────────────────────────────
// stipCaricato = valore effettivamente addebitato alla SF (dal log)
// stipCorretto = valoreGiocatore × 10%
// contrattoId  = null se proposta ancora PENDING
// sfOnlyFix    = true se contratto già corretto ma SF sbagliata
const CASI = [
  // A) Contratti già creati
  { logId: 4234, giocatoreNome: "Mario Gila",         stipCaricato: 3.30,  stipCorretto: 3.00,  contrattoId: 687,  propostaId: 11 },
  { logId: 4237, giocatoreNome: "Goncalo Ramos",      stipCaricato: 12.10, stipCorretto: 3.00,  contrattoId: 685,  propostaId: 14 },
  { logId: 4240, giocatoreNome: "Lazar Samardzic",    stipCaricato: 2.20,  stipCorretto: 1.60,  contrattoId: 678,  propostaId: 17 },
  { logId: 4241, giocatoreNome: "Eivind Helland",     stipCaricato: 1.20,  stipCorretto: 0.80,  contrattoId: 681,  propostaId: 18 },
  { logId: 4243, giocatoreNome: "Josep Martinez",     stipCaricato: 2.10,  stipCorretto: 1.00,  contrattoId: 676,  propostaId: 20 },
  { logId: 4244, giocatoreNome: "Branimir Mlacic",    stipCaricato: 0.95,  stipCorretto: 0.50,  contrattoId: 682,  propostaId: 21 },
  { logId: 4247, giocatoreNome: "Matteo Pessina",     stipCaricato: 0.80,  stipCorretto: 0.50,  contrattoId: 680,  propostaId: 24 },
  { logId: 4248, giocatoreNome: "Lassana Coulibaly",  stipCaricato: 0.45,  stipCorretto: 0.22,  contrattoId: 679,  propostaId: 25 },
  { logId: 4249, giocatoreNome: "Lorenzo Palmisani",  stipCaricato: 0.50,  stipCorretto: 0.40,  contrattoId: 686,  propostaId: 26 },
  // B) Contratto già corretto, solo SF errata
  { logId: 4245, giocatoreNome: "Tarik Muharemovic",  stipCaricato: 2.76,  stipCorretto: 2.50,  contrattoId: 684,  propostaId: 22, sfOnlyFix: true },
  // C) Solo proposta PENDING (contratto non ancora creato)
  { logId: 4236, giocatoreNome: "Nico Paz",           stipCaricato: 15.11, stipCorretto: 8.00,  contrattoId: null, propostaId: null },
  { logId: 4238, giocatoreNome: "Juan Miranda",       stipCaricato: 1.80,  stipCorretto: 1.50,  contrattoId: null, propostaId: null },
  { logId: 4239, giocatoreNome: "Tommaso Martinelli", stipCaricato: 1.20,  stipCorretto: 0.50,  contrattoId: null, propostaId: null },
  { logId: 4242, giocatoreNome: "Mariano Troilo",     stipCaricato: 1.30,  stipCorretto: 1.00,  contrattoId: 688,  propostaId: 19 },
  { logId: 4246, giocatoreNome: "Dodo",               stipCaricato: 2.22,  stipCorretto: 1.60,  contrattoId: null, propostaId: null },
  { logId: 4250, giocatoreNome: "Kaiki",              stipCaricato: 2.82,  stipCorretto: 1.40,  contrattoId: null, propostaId: null },
];

(async () => {
  console.log(`\n══════════════════════════════════════════════════════════`);
  console.log(`  FIX stipendi asta 2026-07-08 · ${APPLY ? "APPLY ✅" : "DRY-RUN 🔍"}`);
  console.log(`══════════════════════════════════════════════════════════\n`);

  // ── Risolvi fantaTeamId da log ────────────────────────────────────────────
  for (const caso of CASI) {
    const log = await prisma.log.findUnique({
      where: { id: caso.logId },
      select: { dettaglio: true },
    });
    if (!log) { console.error(`Log #${caso.logId} non trovato!`); process.exit(1); }
    const det = JSON.parse(log.dettaglio);
    caso.fantaTeamId = det.fantaTeamId;
  }

  // ── Calcola delta e raggruppa per team ────────────────────────────────────
  const byTeam = new Map();
  for (const caso of CASI) {
    caso.delta = r2(caso.stipCaricato - caso.stipCorretto);
    if (!byTeam.has(caso.fantaTeamId)) {
      byTeam.set(caso.fantaTeamId, { fantaTeamId: caso.fantaTeamId, totalDelta: 0, casi: [] });
    }
    const t = byTeam.get(caso.fantaTeamId);
    t.totalDelta = r2(t.totalDelta + caso.delta);
    t.casi.push(caso);
  }

  // ── Carica SF correnti ────────────────────────────────────────────────────
  const teamIds = [...byTeam.keys()];
  const sfRecords = await prisma.situazioneFinanziaria.findMany({
    where: { fantaTeamId: { in: teamIds } },
    include: { fantaTeam: { select: { nome: true } } },
  });
  const sfMap = new Map(sfRecords.map(sf => [sf.fantaTeamId, sf]));

  // ── Carica proposte PENDING per categoria C ───────────────────────────────
  const pendingCasi = CASI.filter(c => !c.contrattoId);
  let propostaByNome = new Map();
  if (pendingCasi.length > 0) {
    const pendingTeamIds = pendingCasi.map(c => c.fantaTeamId);
    const pendingProposte = await prisma.propostaContrattoAsta.findMany({
      where: {
        status: 'PENDING',
        fantaTeamId: { in: pendingTeamIds },
        createdAt: { gte: new Date('2026-07-08T00:00:00Z') },
      },
      include: { giocatore: { select: { nome: true } } },
    });
    propostaByNome = new Map(pendingProposte.map(p => [p.giocatore.nome, p]));
  }

  // ── STAMPA SIMULAZIONE ────────────────────────────────────────────────────
  for (const [ftId, t] of byTeam) {
    const sf = sfMap.get(ftId);
    const teamNome = sf?.fantaTeam?.nome ?? `team#${ftId}`;
    const cPre  = Number(sf?.crediti    ?? 0);
    const sPre  = Number(sf?.stipendi   ?? 0);
    const pPre  = Number(sf?.patrimonio ?? 0);
    console.log(`\n─── ${teamNome}  (rimborso totale: +${t.totalDelta.toFixed(2)} M) ───`);
    console.log(`    crediti:    ${cPre.toFixed(2)} → ${r2(cPre + t.totalDelta).toFixed(2)}`);
    console.log(`    stipendi:   ${sPre.toFixed(2)} → ${r2(sPre - t.totalDelta).toFixed(2)}`);
    console.log(`    patrimonio: ${pPre.toFixed(2)} → ${r2(pPre + t.totalDelta).toFixed(2)}`);
    for (const caso of t.casi) {
      const cat = caso.contrattoId
        ? (caso.sfOnlyFix ? '[B SF-only] ' : '[A ctr+SF]  ')
        : '[C prop+SF] ';
      const proposta = propostaByNome.get(caso.giocatoreNome);
      const extra = caso.contrattoId
        ? `contratto#${caso.contrattoId}${caso.sfOnlyFix ? ' (importoOperazione già OK)' : ''}`
        : `proposta#${proposta?.id ?? '?'} PENDING`;
      console.log(`    ${cat}${caso.giocatoreNome.padEnd(22)} ${caso.stipCaricato.toFixed(2)}→${caso.stipCorretto.toFixed(2)} Δ+${caso.delta.toFixed(2)}  ${extra}`);
    }
  }

  const totaleGlobale = CASI.reduce((s, c) => r2(s + c.delta), 0);
  console.log(`\nTotale rimborso globale: +${totaleGlobale.toFixed(2)} M su ${byTeam.size} team`);

  if (!APPLY) {
    console.log('\n[DRY-RUN] Nessuna modifica. Riesegui con --apply per applicare.\n');
    await prisma.$disconnect();
    return;
  }

  // ── APPLY ─────────────────────────────────────────────────────────────────
  console.log('\n[APPLY] Avvio correzioni...\n');
  let ok = 0, errori = 0;

  for (const caso of CASI) {
    if (caso.delta === 0) { console.log(`  skip ${caso.giocatoreNome}: delta=0`); continue; }

    const sf = sfMap.get(caso.fantaTeamId);
    if (!sf) { console.error(`  ERRORE: SF non trovata fantaTeamId=${caso.fantaTeamId}`); errori++; continue; }

    const proposta = !caso.contrattoId ? propostaByNome.get(caso.giocatoreNome) : null;
    if (!caso.contrattoId && !proposta) {
      console.error(`  ERRORE: proposta PENDING non trovata per ${caso.giocatoreNome}`);
      errori++;
      continue;
    }

    try {
      await prisma.$transaction(async (tx) => {
        // A) Correggi importoOperazione contratto
        if (caso.contrattoId && !caso.sfOnlyFix) {
          await tx.contratto.update({
            where: { id: caso.contrattoId },
            data:  { importoOperazione: caso.stipCorretto },
          });
        }

        // C) Correggi proposta PENDING: stipendio + costoTotale
        if (proposta) {
          await tx.propostaContrattoAsta.update({
            where: { id: proposta.id },
            data: {
              stipendio:    caso.stipCorretto,
              costoTotale:  r2(Number(proposta.offerta) + caso.stipCorretto),
            },
          });
        }

        // Tutti: correggi SF
        const pre = {
          crediti:    Number(sf.crediti),
          stipendi:   Number(sf.stipendi),
          patrimonio: Number(sf.patrimonio),
        };
        const post = {
          crediti:    r2(pre.crediti    + caso.delta),
          stipendi:   r2(pre.stipendi   - caso.delta),
          patrimonio: r2(pre.patrimonio + caso.delta),
        };
        await tx.situazioneFinanziaria.update({ where: { id: sf.id }, data: post });

        // Aggiorna cache locale per iterazioni successive sullo stesso team
        sf.crediti    = post.crediti;
        sf.stipendi   = post.stipendi;
        sf.patrimonio = post.patrimonio;

        // Correggi il log entry originale (sfPost + cTot + stipendio)
        // così la riga "Acquisto asta" nella pagina movimenti mostra già i valori giusti.
        const logOriginale = await tx.log.findUnique({
          where: { id: caso.logId },
          select: { dettaglio: true },
        });
        if (logOriginale) {
          const det = JSON.parse(logOriginale.dettaglio);
          det.stipendio = caso.stipCorretto;
          det.cTot      = r2(Number(det.prezzoAcquisto ?? 0) + caso.stipCorretto);
          if (det.sfPost) {
            det.sfPost.crediti    = r2(Number(det.sfPost.crediti    ?? 0) + caso.delta);
            det.sfPost.stipendi   = r2(Number(det.sfPost.stipendi   ?? 0) - caso.delta);
            det.sfPost.patrimonio = r2(Number(det.sfPost.patrimonio ?? 0) + caso.delta);
          }
          await tx.log.update({
            where: { id: caso.logId },
            data:  { dettaglio: JSON.stringify(det) },
          });
        }

        // Log audit della correzione
        const logEntry = await tx.log.create({
          data: {
            azione:   'UPDATE',
            entita:   caso.contrattoId ? 'contratto' : 'proposta_contratto_asta',
            entitaId: caso.contrattoId ?? proposta?.id ?? null,
            dettaglio: JSON.stringify({
              tipo:          'fix-stipendio-asta-oggi',
              categoria:     caso.contrattoId ? (caso.sfOnlyFix ? 'B' : 'A') : 'C',
              giocatoreNome: caso.giocatoreNome,
              fantaTeamId:   caso.fantaTeamId,
              sfId:          sf.id,
              logOrigineId:  caso.logId,
              contrattoId:   caso.contrattoId ?? null,
              propostaId:    proposta?.id ?? null,
              stipCaricato:  caso.stipCaricato,
              stipCorretto:  caso.stipCorretto,
              delta:         caso.delta,
              sfPre:         pre,
              sfPost:        post,
              rollbackSQL:   sfRollbackSQL(sf.id, pre),
            }),
            adminId: ADMIN_ID,
          },
        });

        // MovimentoFinanziario AGGIUSTAMENTO con importo=delta
        // (genera riga "Correzione stipendio asta" nella pagina movimenti)
        await tx.movimentoFinanziario.create({
          data: {
            fantaTeamId: caso.fantaTeamId,
            sfId:        sf.id,
            importo:     caso.delta,
            causale:     'AGGIUSTAMENTO_MANUALE',
            contesto:    JSON.stringify({
              tipo:          'fix-stipendio-asta-oggi',
              giocatoreNome: caso.giocatoreNome,
              delta:         caso.delta,
              note:          'Rimborso stipendio calcolato su prezzoAcquisto invece di valoreGiocatore TM',
            }),
            logId:       logEntry.id,
            creditiPre:  pre.crediti,
            creditiPost: post.crediti,
          },
        });
      });

      const cat = caso.contrattoId ? (caso.sfOnlyFix ? '[B]' : '[A]') : '[C]';
      console.log(`  ✅ ${cat} ${caso.giocatoreNome}: Δ+${caso.delta.toFixed(2)}`);
      ok++;
    } catch (err) {
      console.error(`  ❌ ${caso.giocatoreNome}: ${err.message}`);
      errori++;
    }
  }

  console.log(`\nFine: ${ok} corretti, ${errori} errori.\n`);
  await prisma.$disconnect();
})();
