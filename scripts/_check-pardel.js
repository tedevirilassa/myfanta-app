'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  const nome = 'Piotr Pardel';

  // Cerca il giocatore nel DB
  const giocatori = await prisma.giocatore.findMany({
    where: { nome: { contains: 'Pardel', mode: 'insensitive' } },
    select: { id: true, nome: true, squadra: true, ruolo: true, valore: true, active: true, updatedAt: true },
  });
  console.log('Giocatori trovati:', JSON.stringify(giocatori, null, 2));

  if (giocatori.length > 0) {
    // Cerca quotazioni per questo giocatore
    const quotazioni = await prisma.quotazione.findMany({
      where: { giocatoreId: { in: giocatori.map(g => g.id) } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, valore: true, fonte: true, createdAt: true },
    });
    console.log('Quotazioni:', JSON.stringify(quotazioni, null, 2));
  }
}

main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
