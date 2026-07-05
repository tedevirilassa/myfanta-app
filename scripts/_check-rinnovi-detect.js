'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');
(async () => {
  const teams = await prisma.fantaTeam.findMany({ select: { id: true } });
  const teamIds = teams.map(t => t.id);
  const contrattiFinestra = await prisma.contratto.findMany({
    where: { fantaTeamId: { in: teamIds } },
    select: { id: true, giocatoreId: true, fantaTeamId: true, tipo: true, valido: true, dataStipula: true, prezzoAcquisto: true },
  });
  const stipulaOrder = (s) => {
    const m = /^(\d{2})-(\d{4})$/.exec(String(s || ''));
    if (!m) return -Infinity;
    return parseInt(m[2], 10) * 12 + parseInt(m[1], 10);
  };
  const giocatoriIds = [...new Set(contrattiFinestra.map(c => c.giocatoreId))];
  const storia = await prisma.contratto.findMany({
    where: { giocatoreId: { in: giocatoriIds } },
    select: { id: true, giocatoreId: true, fantaTeamId: true, dataStipula: true },
  });
  const perG = new Map();
  for (const c of storia) {
    if (!perG.has(c.giocatoreId)) perG.set(c.giocatoreId, []);
    perG.get(c.giocatoreId).push(c);
  }
  const rinnovi = new Set();
  for (const [gid, arr] of perG) {
    arr.sort((a, b) => stipulaOrder(a.dataStipula) - stipulaOrder(b.dataStipula) || a.id - b.id);
    for (let i = 1; i < arr.length; i++) {
      if (arr[i].fantaTeamId === arr[i-1].fantaTeamId) rinnovi.add(arr[i].id);
    }
  }
  console.log(`Contratti rilevati come rinnovo: ${rinnovi.size}`);
  const cInRange = contrattiFinestra.filter(c => {
    const m = /^(\d{2})-(\d{4})$/.exec(String(c.dataStipula || ''));
    if (!m) return false;
    const dt = new Date(parseInt(m[2],10), parseInt(m[1],10)-1, 1);
    return dt >= new Date(2026,6,1) && dt <= new Date(2027,5,15);
  });
  const rinnInRange = cInRange.filter(c => rinnovi.has(c.id));
  console.log(`Contratti in range 07/2026-06/2027: ${cInRange.length}, di cui rinnovi: ${rinnInRange.length}`);
  // Mostra qualche esempio
  const sample = [...rinnInRange].slice(0, 15);
  for (const c of sample) {
    const stor = perG.get(c.giocatoreId).map(x => `${x.dataStipula}#${x.id}(t${x.fantaTeamId})`).join(' → ');
    console.log(`  #${c.id} g=${c.giocatoreId} team=${c.fantaTeamId} data=${c.dataStipula} prezzo=${c.prezzoAcquisto}  storia: ${stor}`);
  }
  await prisma.$disconnect();
})().catch(e => { console.error(e); process.exit(1); });
