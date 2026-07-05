'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');
(async () => {
  const logs = await prisma.log.findMany({
    where: { entita: 'premi_erogati', azione: 'CREATE', rollbacked: false },
    select: { id: true, dettaglio: true, createdAt: true },
    orderBy: { id: 'desc' },
  });
  console.log(`Log premi_erogati (CREATE, non rollbacked): ${logs.length}`);
  const sfAll = await prisma.situazioneFinanziaria.findMany({ select: { id: true, fantaTeamId: true, nomePresidente: true } });
  const mapSf = new Map(sfAll.map(s => [s.id, s]));
  const perTeam = new Map();
  for (const l of logs) {
    let d; try { d = JSON.parse(l.dettaglio); } catch { continue; }
    console.log(` #${l.id} ${l.createdAt.toISOString().slice(0,10)} tipo=${d.tipo} totale=${d.totale} movimenti=${(d.movimenti||[]).length}`);
    for (const m of (d.movimenti || [])) {
      const sf = mapSf.get(m.sfId);
      if (!sf) { console.log('   ! sfId non mappato', m.sfId); continue; }
      const cur = perTeam.get(sf.fantaTeamId) || { nome: sf.nomePresidente, sum: 0 };
      cur.sum += Number(m.premio || 0);
      perTeam.set(sf.fantaTeamId, cur);
    }
  }
  console.log('\nTotale premi per team:');
  for (const [tid, v] of perTeam) console.log(` team=${tid} pres=${v.nome} totale=${v.sum.toFixed(2)}`);
  await prisma.$disconnect();
})().catch(e => { console.error(e); process.exit(1); });
