// Fix: rimuove righe ORPHAN_ROSA (rosa senza contratto valido)
// Create da approveSvincoliInattivi prima del fix (Nkunku, Di Gregorio).
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');

async function main() {
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

  const contratti = await prisma.contratto.findMany({ where: { valido: true }, select: { fantaTeamId: true, giocatoreId: true } });
  const rosa = await prisma.rosaGiocatore.findMany({ select: { id: true, fantaTeamId: true, giocatoreId: true, categoria: true } });
  const contrattoKeys = new Set(contratti.map(c => `${c.fantaTeamId}:${c.giocatoreId}`));

  const orphans = rosa.filter(r => !contrattoKeys.has(`${r.fantaTeamId}:${r.giocatoreId}`));

  if (orphans.length === 0) {
    console.log('Nessuna riga ORPHAN_ROSA da correggere. ✅');
    await prisma.$disconnect();
    return;
  }

  const teams = await prisma.fantaTeam.findMany({ select: { id: true, nome: true } });
  const giocatori = await prisma.giocatore.findMany({ select: { id: true, nome: true, active: true } });
  const tNome = id => teams.find(t => t.id === id)?.nome || `team${id}`;
  const gInfo = id => giocatori.find(g => g.id === id);

  console.log(`Rimuovo ${orphans.length} righe ORPHAN_ROSA:`);
  for (const r of orphans) {
    const g = gInfo(r.giocatoreId);
    console.log(`  - rosa#${r.id} ${tNome(r.fantaTeamId)} [${r.categoria}] ${g ? `${g.nome} (id=${g.id}, active=${g.active})` : `giocatore#${r.giocatoreId} INESISTENTE`}`);
    await prisma.rosaGiocatore.delete({ where: { id: r.id } });
  }

  // Verifica finale
  const rimanenti = await prisma.rosaGiocatore.findMany({
    where: { OR: orphans.map(o => ({ id: o.id })) },
    select: { id: true },
  });
  console.log(`\nVerifica: righe residue = ${rimanenti.length}. ${rimanenti.length === 0 ? '✅ pulizia completata' : '⚠ ancora presenti'}`);

  await prisma.$disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
