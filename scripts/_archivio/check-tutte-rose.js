require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

const ROLE_MAX = { P: 3, D: 8, C: 8, A: 6 };

async function main() {
  const teams = await prisma.fantaTeam.findMany({ orderBy: { nome: 'asc' } });

  for (const team of teams) {
    const contratti = await prisma.contratto.findMany({
      where: { fantaTeamId: team.id, valido: true },
      select: { giocatoreId: true },
    });
    const rosa = await prisma.rosaGiocatore.findMany({
      where: { fantaTeamId: team.id },
      include: { giocatore: { select: { ruolo: true, nome: true } } },
    });

    const validIds = new Set(contratti.map(c => c.giocatoreId));
    const rosaIds  = new Set(rosa.map(r => r.giocatoreId));

    const missing = contratti.filter(c => !rosaIds.has(c.giocatoreId));
    const orphans = rosa.filter(r => !validIds.has(r.giocatoreId));
    const inRosa  = rosa.filter(r => r.categoria === 'InRosa');

    const violations = Object.entries(ROLE_MAX)
      .map(([ruolo, max]) => ({ ruolo, count: inRosa.filter(r => r.giocatore.ruolo === ruolo).length, max }))
      .filter(v => v.count > v.max);

    const problems = [];
    if (missing.length > 0) problems.push(`MISSING_ROSA=${missing.length} [${missing.map(c => c.giocatoreId).join(',')}]`);
    if (orphans.length > 0) problems.push(`ORPHAN_ROSA=${orphans.length}`);
    if (violations.length > 0) problems.push(`SLOT_VIOLATION=[${violations.map(v => v.ruolo+':'+v.count+'/'+v.max).join(',')}]`);

    if (problems.length > 0) {
      console.log(`\n[PROBLEMA] ${team.nome} (id:${team.id})`);
      problems.forEach(p => console.log('  ' + p));
    } else {
      console.log(`[OK] ${team.nome}`);
    }
  }
}
main().catch(console.error).finally(() => prisma.$disconnect());
