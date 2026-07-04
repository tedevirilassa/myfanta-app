'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  const p = await prisma.parametro.findUnique({ where: { chiave: 'serie_a_teams' } });
  const serieA = JSON.parse(p.valore); // array di nomi
  console.log('Serie A configurata (' + serieA.length + '):', serieA.sort().join(', '));

  // Squadre distinte nei giocatori attivi nel DB
  const squadreDb = await prisma.giocatore.findMany({
    where:  { active: true, squadra: { not: null } },
    select: { squadra: true },
    distinct: ['squadra'],
    orderBy: { squadra: 'asc' },
  });
  const nomiDb = squadreDb.map(r => r.squadra).filter(Boolean);

  const retrocesse = nomiDb.filter(s => !serieA.includes(s));
  console.log('\nSquadre attive nel DB NON in Serie A configurata (' + retrocesse.length + '):');
  retrocesse.forEach(s => console.log(' -', s));

  // Conta giocatori attivi per ciascuna squadra retrocessa
  for (const sq of retrocesse) {
    const cnt = await prisma.giocatore.count({ where: { squadra: sq, active: true } });
    console.log(`   ${sq}: ${cnt} giocatori attivi`);
  }
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
