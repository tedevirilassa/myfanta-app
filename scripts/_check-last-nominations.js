'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  // Ultima auctionDate
  const ultima = await prisma.nomination.findFirst({
    orderBy: { auctionDate: 'desc' },
    select: { auctionDate: true }
  });
  if (!ultima) { console.log('Nessuna nomination trovata'); return; }

  const data = ultima.auctionDate;
  console.log(`Ultima tornata: ${data.toISOString().split('T')[0]}`);

  // Filtra per giorno (auctionDate può avere orario diverso)
  const dayStart = new Date(data); dayStart.setUTCHours(0,0,0,0);
  const dayEnd   = new Date(data); dayEnd.setUTCHours(23,59,59,999);

  const nominations = await prisma.nomination.findMany({
    where: { auctionDate: { gte: dayStart, lte: dayEnd } },
    include: {
      giocatore: { select: { nome: true, ruolo: true, squadra: true } },
      user: { select: { email: true } },
    },
    orderBy: { status: 'asc' }
  });

  // Offerte rivelate per questa tornata
  const offerte = await prisma.offertaAsta.findMany({
    where: { auctionDate: { gte: dayStart, lte: dayEnd }, revealed: true },
    include: { fantaTeam: { select: { nome: true } } },
    orderBy: { importo: 'desc' }
  });
  const offerteMap = {};
  for (const o of offerte) {
    if (!offerteMap[o.giocatoreId]) offerteMap[o.giocatoreId] = [];
    offerteMap[o.giocatoreId].push(o);
  }

  console.log(`\nTotale nomination: ${nominations.length}`);
  for (const n of nominations) {
    const ofs = offerteMap[n.giocatoreId] || [];
    const vincitore = ofs[0];
    console.log(`  [${n.status}] ${n.giocatore.nome} (${n.giocatore.ruolo} - ${n.giocatore.squadra})`
      + (vincitore ? ` → ${vincitore.fantaTeam?.nome} ${vincitore.importo}cr` : ''));
  }

  const completate = nominations.filter(n => n.status === 'COMPLETED');
  console.log(`\nCOMPLETED: ${completate.length}/${nominations.length}`);
}

main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
