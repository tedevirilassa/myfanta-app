'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

(async () => {
  const teams = await prisma.fantaTeam.findMany({
    include: {
      user: { select: { nickname: true, email: true } },
      situazioniFinanziarie: { select: { stipendi: true } },
      contratti: {
        where: { valido: true },
        select: { importoOperazione: true },
      },
    },
  });

  const rows = teams.map(t => {
    const presidente = t.user?.nickname || t.user?.email || '—';
    const sfStip = t.situazioniFinanziarie.reduce((s, sf) => s + Number(sf.stipendi || 0), 0);
    const cSum = t.contratti.reduce((s, c) => s + Number(c.importoOperazione || 0), 0);
    return {
      presidente,
      team: t.nome,
      nGiocatori: t.contratti.length,
      stipendiSF:  Math.round(sfStip * 100) / 100,
      stipendiCalc: Math.round(cSum * 100) / 100,
    };
  }).sort((a, b) => b.stipendiSF - a.stipendiSF);

  const pad = (s, n) => String(s).padEnd(n);
  const num = (v, n = 8) => String(v.toFixed(2)).padStart(n);
  console.log(pad('Presidente', 22) + pad('Team', 26) + '  N   SF.stipendi   Sum(contratti)');
  console.log('-'.repeat(78));
  let tot = 0;
  for (const r of rows) {
    const flag = Math.abs(r.stipendiSF - r.stipendiCalc) > 0.01 ? '  ⚠' : '';
    console.log(pad(r.presidente, 22) + pad(r.team, 26) + String(r.nGiocatori).padStart(3) + '   ' + num(r.stipendiSF, 10) + '   ' + num(r.stipendiCalc, 10) + flag);
    tot += r.stipendiSF;
  }
  console.log('-'.repeat(78));
  console.log(pad('TOTALE', 51) + num(Math.round(tot * 100) / 100, 10));
  await prisma.$disconnect();
})().catch(e => { console.error(e); process.exit(1); });
