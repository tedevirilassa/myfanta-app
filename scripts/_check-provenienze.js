'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');
(async () => {
  const teams = await prisma.fantaTeam.findMany({ include: { user: { select: { nickname: true, email: true } } } });
  const teamNames = new Set();
  const teamKeys  = {}; // key → { id, nome }
  for (const t of teams) {
    const keys = [t.nome, t.user?.nickname, t.user?.email].filter(Boolean);
    for (const k of keys) { teamNames.add(k); teamKeys[k] = { id: t.id, nome: t.nome }; }
  }
  console.log('Team keys distinct:', [...teamNames].join(' | '));

  const dist = await prisma.contratto.findMany({ where: { valido: true }, select: { provenienza: true, tipo: true } });
  const map = new Map();
  for (const c of dist) {
    const k = c.provenienza || '(null)';
    map.set(k, (map.get(k) || 0) + 1);
  }
  console.log('\nProvenienze contratti VALID (count):');
  for (const [k,v] of [...map.entries()].sort((a,b)=>b[1]-a[1])) console.log(' ', v.toString().padStart(4), k);
  await prisma.$disconnect();
})().catch(e => { console.error(e); process.exit(1); });
