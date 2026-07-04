'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  const g = await prisma.giocatore.findFirst({
    where: { nome: { contains: 'Palestra', mode: 'insensitive' } },
    select: { id: true, nome: true, squadra: true, active: true, ruolo: true }
  });
  if (!g) { console.log('Non trovato'); return; }
  console.log('Giocatore:', JSON.stringify(g));

  const contratti = await prisma.contratto.findMany({
    where: { giocatoreId: g.id },
    include: { fantaTeam: { select: { nome: true } } },
    orderBy: { createdAt: 'desc' }
  });
  console.log('\nContratti:', JSON.stringify(contratti, null, 2));
}

main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
