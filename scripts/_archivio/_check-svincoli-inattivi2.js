'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  // Conta giocatori inattivi
  const inattivi = await prisma.giocatore.count({ where: { active: false } });
  console.log('Giocatori active=false:', inattivi);

  // Contratti validi su giocatori inattivi
  const contratti = await prisma.contratto.findMany({
    where: { valido: true, giocatore: { active: false } },
    include: {
      giocatore: { select: { nome: true, squadra: true, active: true } },
      fantaTeam: { select: { nome: true } },
    },
  });
  console.log('Contratti validi su inattivi:', contratti.length);
  contratti.forEach(c => {
    console.log(` - ${c.giocatore.nome} (${c.giocatore.squadra}) → ${c.fantaTeam.nome} [${c.tipo}]`);
  });

  // Campione: primi 5 giocatori inattivi
  const sample = await prisma.giocatore.findMany({
    where: { active: false },
    select: { nome: true, squadra: true, active: true, updatedAt: true },
    take: 5,
    orderBy: { updatedAt: 'desc' },
  });
  console.log('\nUltimi inattivati:', JSON.stringify(sample, null, 2));
}

main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
