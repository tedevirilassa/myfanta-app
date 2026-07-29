'use strict';
// Trova e rimuove rosaGiocatore orfani: record senza contratto valido per quel team.
// Causa: confermaProposta/processExpiredProposte non cancellava la riga del vecchio team.
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const { PrismaPg }     = require('@prisma/adapter-pg');
const { Pool }         = require('pg');

const pool   = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

const DRY_RUN = process.argv[2] !== '--apply';

(async () => {
  const tutti = await prisma.rosaGiocatore.findMany({
    include: { giocatore: { select: { nome: true, ruolo: true } } },
  });

  const orfani = [];
  for (const r of tutti) {
    const contratto = await prisma.contratto.findFirst({
      where: { fantaTeamId: r.fantaTeamId, giocatoreId: r.giocatoreId, valido: true },
    });
    if (!contratto) orfani.push(r);
  }

  console.log(`\nRecord rosaGiocatore totali : ${tutti.length}`);
  console.log(`Record orfani (no contratto): ${orfani.length}`);

  for (const r of orfani) {
    const nome = r.giocatore?.nome || `id=${r.giocatoreId}`;
    console.log(`  [ORFANO] teamId=${r.fantaTeamId} giocatore="${nome}" (${r.giocatore?.ruolo}) cat=${r.categoria}`);
  }

  if (DRY_RUN) {
    console.log('\nDRY RUN — nessuna modifica. Riesegui con --apply per cancellare.');
  } else {
    for (const r of orfani) {
      await prisma.rosaGiocatore.deleteMany({
        where: { fantaTeamId: r.fantaTeamId, giocatoreId: r.giocatoreId },
      });
    }
    console.log(`\nRimossi ${orfani.length} record orfani.`);
  }

  await prisma.$disconnect();
  await pool.end();
})().catch(e => { console.error(e); process.exit(1); });
