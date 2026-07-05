'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');
(async () => {
  const rows = await prisma.propostaContrattoAsta.findMany({
    where: { status: 'PENDING' },
    include: {
      giocatore: { select: { id: true, nome: true, availability: true } },
      user:      { select: { id: true, email: true } },
      fantaTeam: { select: { id: true, nome: true } },
    },
  });
  console.log('PENDING PropostaContrattoAsta:', rows.length);
  for (const r of rows) {
    console.log(`  #${r.id} ${r.giocatore.nome} (av=${r.giocatore.availability}) team=${r.fantaTeam.nome} user=${r.user.email}`);
    console.log(`     auctionDate=${r.auctionDate.toISOString()} offerta=${r.offerta} stipendio=${r.stipendio} cTot=${r.costoTotale}`);
  }
  await prisma.$disconnect();
})().catch(e => { console.error(e); process.exit(1); });
