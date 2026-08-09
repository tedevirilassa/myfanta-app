require('dotenv').config();
const p = require('../src/lib/prisma');
(async () => {
  const g = await p.giocatore.findFirst({
    where: { nome: { contains: 'Muharemovic', mode: 'insensitive' } },
    select: { id: true, nome: true, squadra: true, valore: true, active: true },
  });
  console.log(g);
  await p.$disconnect();
})().catch(e => { console.error(e.message); process.exit(1); });
