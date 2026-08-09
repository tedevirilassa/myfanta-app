'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');
(async () => {
  const rows = await prisma.movimentoFinanziario.groupBy({
    by: ['causale'],
    _sum: { importo: true },
    _count: { _all: true },
  });
  console.log('Totale per causale:');
  for (const r of rows) console.log('  ', r.causale.padEnd(35), 'n=', String(r._count._all).padStart(4), 'sum=', r._sum.importo?.toString());

  console.log('\nUltimi 30 movimenti (per capire causale premi):');
  const last = await prisma.movimentoFinanziario.findMany({
    orderBy: { id: 'desc' },
    take: 30,
    include: { log: { select: { entita: true, dettaglio: true } } },
  });
  for (const m of last) {
    let ctx = m.contesto;
    if (ctx && ctx.length > 90) ctx = ctx.slice(0, 90) + '…';
    console.log(`  #${m.id} team=${m.fantaTeamId} ${m.causale.padEnd(32)} imp=${m.importo}  ctx=${ctx || ''}`);
  }
  await prisma.$disconnect();
})().catch(e => { console.error(e); process.exit(1); });
