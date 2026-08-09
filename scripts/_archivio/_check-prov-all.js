'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');
(async () => {
  const rs = await prisma.contratto.groupBy({ by: ['provenienza'], _count: { _all: true } });
  for (const r of rs.sort((a,b)=>b._count._all-a._count._all)) console.log(String(r._count._all).padStart(4), r.provenienza);
  await prisma.$disconnect();
})().catch(e=>{console.error(e);process.exit(1);});
