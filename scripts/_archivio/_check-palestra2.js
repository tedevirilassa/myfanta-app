'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  const g = await prisma.giocatore.findFirst({
    where: { nome: { contains: 'Palestra', mode: 'insensitive' } },
    select: { id: true, nome: true, squadra: true, active: true, updatedAt: true }
  });
  if (!g) { console.log('Non trovato'); return; }
  console.log('Giocatore:', JSON.stringify(g));

  const quotazioni = await prisma.quotazione.findMany({
    where: { giocatoreId: g.id },
    orderBy: { createdAt: 'desc' },
    take: 5,
    select: { valore: true, fonte: true, createdAt: true }
  });
  console.log('Ultime quotazioni:', JSON.stringify(quotazioni, null, 2));

  // Storico scraping Cagliari
  const storico = await prisma.parametro.findUnique({ where: { chiave: 'scraping_tm_storico' } });
  if (storico) {
    const data = JSON.parse(storico.valore);
    console.log('Ultimo scraping Cagliari:', data['Cagliari'] || 'mai');
  }
}

main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
