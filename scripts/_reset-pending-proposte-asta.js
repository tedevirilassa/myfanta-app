'use strict';
/**
 * Annulla TUTTE le PropostaContrattoAsta in stato PENDING, rimborsa la SF
 * al valore pre-assegnazione, cancella le offerte asta e riporta le nomination
 * a CANCELLED.
 *
 * Per ciascuna proposta PENDING:
 *   1. Legge dal Log (entita='proposta_contratto_asta') l'entry di creazione
 *      corrispondente e ne estrae sfId + sfPre.
 *   2. Ripristina la SF ai valori sfPre esatti (crediti, patrimonio, stipendi).
 *   3. Setta proposta.status = 'RELEASED'.
 *   4. Riporta Nomination (COMPLETED) → CANCELLED per (giocatoreId, auctionDate).
 *   5. Cancella tutte le OffertaAsta per (giocatoreId, auctionDate).
 *   6. Garantisce Giocatore.availability = 'available'.
 *
 * Uso:
 *   node scripts/_reset-pending-proposte-asta.js            # dry-run
 *   node scripts/_reset-pending-proposte-asta.js --apply    # esegue
 */
require('dotenv').config();
const prisma = require('../src/lib/prisma');

const APPLY = process.argv.includes('--apply');

async function findCreationLog(proposta) {
  // Cerca log CREATE proposta_contratto_asta con stesso auctionDate+giocatoreId+fantaTeamId
  const logs = await prisma.log.findMany({
    where: {
      entita: 'proposta_contratto_asta',
      azione: 'CREATE',
      createdAt: { lte: new Date() },
    },
    orderBy: { id: 'desc' },
    take: 500,
  });
  for (const l of logs) {
    if (!l.dettaglio) continue;
    let d;
    try { d = JSON.parse(l.dettaglio); } catch { continue; }
    if (d.tipo !== 'asta-proposta') continue;
    if (d.giocatoreId !== proposta.giocatoreId) continue;
    if (d.fantaTeamId !== proposta.fantaTeamId) continue;
    // Confronta auctionDate come ISO
    if (new Date(d.auctionDate).getTime() !== new Date(proposta.auctionDate).getTime()) continue;
    return { log: l, dettaglio: d };
  }
  return null;
}

async function main() {
  const proposte = await prisma.propostaContrattoAsta.findMany({
    where: { status: 'PENDING' },
    include: {
      giocatore: { select: { id: true, nome: true, availability: true } },
      fantaTeam: { select: { id: true, nome: true } },
      user:      { select: { id: true, email: true } },
    },
    orderBy: { id: 'asc' },
  });

  console.log(`Proposte PENDING trovate: ${proposte.length}`);
  if (proposte.length === 0) { await prisma.$disconnect(); return; }

  const plans = [];
  for (const p of proposte) {
    const found = await findCreationLog(p);
    if (!found) {
      console.log(`  ✗ #${p.id} ${p.giocatore.nome}: log di creazione NON trovato → SKIP`);
      continue;
    }
    const { sfId, sfPre } = found.dettaglio;
    if (!sfId || !sfPre) {
      console.log(`  ✗ #${p.id} ${p.giocatore.nome}: log senza sfId/sfPre → SKIP`);
      continue;
    }
    const offCount = await prisma.offertaAsta.count({
      where: { giocatoreId: p.giocatoreId, auctionDate: p.auctionDate },
    });
    const nomCount = await prisma.nomination.count({
      where: { giocatoreId: p.giocatoreId, auctionDate: p.auctionDate, status: 'COMPLETED' },
    });
    plans.push({ proposta: p, logId: found.log.id, sfId, sfPre, offCount, nomCount });
    console.log(
      `  #${p.id} ${p.giocatore.nome} (team ${p.fantaTeam.nome})  ` +
      `auction=${p.auctionDate.toISOString().slice(0,10)}  ` +
      `sfPre.crediti=${sfPre.crediti} patrimonio=${sfPre.patrimonio} stipendi=${sfPre.stipendi}  ` +
      `offerte=${offCount} nomCOMPL=${nomCount}`
    );
  }

  if (!APPLY) {
    console.log('\nDRY-RUN: nessuna modifica. Rilancia con --apply per eseguire.');
    await prisma.$disconnect();
    return;
  }

  // Determina un adminId per il log (primo ADMIN attivo)
  const admin = await prisma.user.findFirst({ where: { role: 'ADMIN', isActive: true } });
  const adminId = admin?.id || 1;

  let ok = 0;
  for (const plan of plans) {
    const { proposta: p, sfId, sfPre } = plan;
    try {
      await prisma.$transaction(async (tx) => {
        // 1. Ripristina SF
        await tx.situazioneFinanziaria.update({
          where: { id: sfId },
          data:  {
            crediti:    sfPre.crediti,
            patrimonio: sfPre.patrimonio,
            stipendi:   sfPre.stipendi,
          },
        });

        // 2. Proposta → RELEASED
        await tx.propostaContrattoAsta.update({
          where: { id: p.id },
          data:  { status: 'RELEASED', updatedAt: new Date() },
        });

        // 3. Nomination COMPLETED → CANCELLED
        await tx.nomination.updateMany({
          where: { giocatoreId: p.giocatoreId, auctionDate: p.auctionDate, status: 'COMPLETED' },
          data:  { status: 'CANCELLED' },
        });

        // 4. Cancella tutte le OffertaAsta per (giocatore, auctionDate)
        await tx.offertaAsta.deleteMany({
          where: { giocatoreId: p.giocatoreId, auctionDate: p.auctionDate },
        });

        // 5. Giocatore torna available
        await tx.giocatore.update({
          where: { id: p.giocatoreId },
          data:  { availability: 'available' },
        });

        // 6. Log azione
        await tx.log.create({
          data: {
            azione:    'UPDATE',
            entita:    'proposta_contratto_asta',
            entitaId:  p.id,
            dettaglio: JSON.stringify({
              tipo:        'reset-manuale-admin',
              motivo:      'annullamento proposte pending — reset asta',
              giocatoreId: p.giocatoreId,
              fantaTeamId: p.fantaTeamId,
              auctionDate: p.auctionDate.toISOString(),
              sfIdRipristinata: sfId,
              sfPre,
            }),
            adminId,
          },
        });
      }, { timeout: 15000 });
      ok++;
      console.log(`  ✓ #${p.id} ${p.giocatore.nome} annullata (SF ripristinata)`);
    } catch (err) {
      console.error(`  ✗ #${p.id} ${p.giocatore.nome}: ${err.message}`);
    }
  }

  console.log(`\nCompletate ${ok}/${plans.length} operazioni.`);
  await prisma.$disconnect();
}

main().catch(e => { console.error(e); process.exit(1); });
