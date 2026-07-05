'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');
(async () => {
  const rows = await prisma.contratto.groupBy({
    by: ['tipo','valido'],
    _count: { _all: true },
    _sum: { prezzoAcquisto: true, importoOperazione: true },
  });
  for (const r of rows) console.log(r.tipo, 'valido='+r.valido, 'n='+r._count._all, 'sumPrezzo='+r._sum.prezzoAcquisto, 'sumImp='+r._sum.importoOperazione);
  console.log('---Bashiru---');
  const del = await prisma.contratto.findMany({
    where: { giocatore: { nome: { contains: 'Bashiru' } } },
    include: { giocatore: { select: { nome: true } }, fantaTeam: { select: { nome: true } } },
    orderBy: { id: 'asc' },
  });
  for (const c of del) console.log(c.id, c.tipo, 'valido='+c.valido, 'team='+c.fantaTeam.nome, 'prov='+c.provenienza, 'dest='+c.destinazione, 'prezzoAcq='+c.prezzoAcquisto, 'importoOp='+c.importoOperazione, 'dataStipula='+c.dataStipula);
  await prisma.$disconnect();
})().catch(e=>{console.error(e);process.exit(1)});
