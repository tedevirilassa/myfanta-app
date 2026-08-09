'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');
(async () => {
  const r = await prisma.contratto.findFirst({ select: { dataStipula: true, dataFine: true } });
  console.log(r);
  console.log('typeof dataStipula:', typeof r?.dataStipula, 'instanceof Date:', r?.dataStipula instanceof Date);
  const list = await prisma.contratto.findMany({
    select: { dataStipula: true },
    orderBy: { dataStipula: 'asc' },
    take: 5,
  });
  console.log('primi 5:');
  for (const x of list) console.log(' ', x.dataStipula);
  await prisma.$disconnect();
})().catch(e => { console.error(e); process.exit(1); });
