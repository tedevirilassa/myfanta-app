'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');
(async () => {
  const rows = await prisma.movimentoFinanziario.groupBy({
    by: ['causale'],
    _sum: { importo: true },
    _count: { _all: true },
  });
  for (const r of rows) console.log(r.causale.padEnd(35), String(r._count._all).padStart(4), '   sum=', r._sum.importo?.toString());
  // Estrai un contesto TRASFERIMENTO_P2P_ACQUISTO per capire se identifica prestito
  const sample = await prisma.movimentoFinanziario.findMany({
    where: { causale: 'TRASFERIMENTO_P2P_ACQUISTO' },
    take: 3, select: { contesto: true },
  });
  console.log('\nCampione contesto TRASFERIMENTO_P2P_ACQUISTO:');
  for (const s of sample) console.log(' ', s.contesto);
  await prisma.$disconnect();
})().catch(e => { console.error(e); process.exit(1); });
