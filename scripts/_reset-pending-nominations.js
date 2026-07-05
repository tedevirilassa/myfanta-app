'use strict';
/**
 * Annulla TUTTE le nomination in stato PENDING e rimette i giocatori sul
 * mercato, eliminando anche le offerte asta collegate.
 *
 * Replica la logica di `annullaNomination` (nomination.controller.js) per
 * ciascuna PENDING:
 *   1. Nomination.status = CANCELLED
 *   2. Giocatore.availability = 'available'
 *   3. delete OffertaAsta where giocatoreId+auctionDate
 *
 * Uso:
 *   node scripts/_reset-pending-nominations.js            # dry-run (default)
 *   node scripts/_reset-pending-nominations.js --apply    # esegue
 */
require('dotenv').config();
const prisma = require('../src/lib/prisma');

const APPLY = process.argv.includes('--apply');

async function main() {
  const noms = await prisma.nomination.findMany({
    where: { status: 'PENDING' },
    include: {
      giocatore: { select: { id: true, nome: true, availability: true } },
      user:      { select: { id: true, email: true } },
    },
    orderBy: { auctionDate: 'asc' },
  });

  console.log(`Nomination PENDING trovate: ${noms.length}`);
  if (noms.length === 0) { await prisma.$disconnect(); return; }

  for (const n of noms) {
    console.log(
      `  #${n.id}  ${n.auctionDate.toISOString().slice(0,10)}  ` +
      `${n.giocatore.nome} (id=${n.giocatore.id}, av=${n.giocatore.availability})  ` +
      `by ${n.user.email}`
    );
  }

  // Conteggio offerte collegate (per report)
  const pairs = noms.map(n => ({ giocatoreId: n.giocatoreId, auctionDate: n.auctionDate }));
  let offCount = 0;
  for (const p of pairs) {
    offCount += await prisma.offertaAsta.count({
      where: { giocatoreId: p.giocatoreId, auctionDate: p.auctionDate },
    });
  }
  console.log(`Offerte asta collegate da eliminare: ${offCount}`);

  if (!APPLY) {
    console.log('\nDRY-RUN: nessuna modifica. Rilancia con --apply per eseguire.');
    await prisma.$disconnect();
    return;
  }

  let okCount = 0;
  for (const n of noms) {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.nomination.update({
          where: { id: n.id },
          data:  { status: 'CANCELLED' },
        });
        await tx.giocatore.update({
          where: { id: n.giocatoreId },
          data:  { availability: 'available' },
        });
        await tx.offertaAsta.deleteMany({
          where: { giocatoreId: n.giocatoreId, auctionDate: n.auctionDate },
        });
      }, { timeout: 10000 });
      okCount++;
      console.log(`  ✓ #${n.id} ${n.giocatore.nome} annullata`);
    } catch (err) {
      console.error(`  ✗ #${n.id} ${n.giocatore.nome}: ${err.message}`);
    }
  }

  console.log(`\nCompletate ${okCount}/${noms.length} cancellazioni.`);
  await prisma.$disconnect();
}

main().catch(e => { console.error(e); process.exit(1); });
