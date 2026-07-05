'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');
(async () => {
  const names = ['La Banda del Gobbo','Giannik','Bope El Burro','Borsello e Tappina'];
  const teams = await prisma.fantaTeam.findMany({
    where: { nome: { in: names } },
    include: { situazioniFinanziarie: true },
  });
  for (const t of teams) {
    for (const sf of t.situazioniFinanziarie) {
      console.log(`${t.nome}  sf#${sf.id}  crediti=${sf.crediti}  patrimonio=${sf.patrimonio}  stipendi=${sf.stipendi}`);
    }
  }
  await prisma.$disconnect();
})().catch(e => { console.error(e); process.exit(1); });
