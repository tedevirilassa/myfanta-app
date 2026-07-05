'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');
(async () => {
  const rows = await prisma.contratto.findMany({
    where: { provenienza: 'Gianni' },
    include: { giocatore: { select: { nome: true } }, fantaTeam: { select: { nome: true } } },
  });
  console.log(`Contratti con provenienza='Gianni': ${rows.length}`);
  for (const c of rows) console.log(` id=${c.id} giocatore=${c.giocatore.nome} fantaTeam=${c.fantaTeam.nome} dest=${c.destinazione} valido=${c.valido} prezzo=${c.prezzoAcquisto} stipula=${c.dataStipula}`);
  // Contratti attivi del team Giannik
  const gianTeam = await prisma.fantaTeam.findFirst({ where: { nome: 'Giannik' }, include: { user: { select: { nickname: true, email: true } } } });
  console.log(`\nTeam Giannik: id=${gianTeam?.id} nickname=${gianTeam?.user?.nickname} email=${gianTeam?.user?.email}`);
  await prisma.$disconnect();
})().catch(e => { console.error(e); process.exit(1); });
