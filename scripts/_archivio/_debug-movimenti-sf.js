'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  // SF ids associati al team di mrdownload (fantaTeamId=2)
  const sfs = await prisma.situazioneFinanziaria.findMany({
    where: { fantaTeamId: 2 },
    select: { id: true, crediti: true, fantaTeamId: true }
  });
  console.log('SF ids team 2:', sfs.map(s => `id=${s.id} crediti=${s.crediti}`).join(', '));
  const sfIds = sfs.map(s => s.id);

  // Log SF per questi ids
  const logs = await prisma.log.findMany({
    where: { entita: 'situazione_finanziaria', entitaId: { in: sfIds } },
    orderBy: { createdAt: 'desc' },
    take: 15,
  });
  console.log(`\nLog SF trovati: ${logs.length}`);
  for (const l of logs) {
    let det = {};
    try { det = JSON.parse(l.dettaglio || '{}'); } catch {}
    console.log(`  [${l.id}] ${l.azione} sfId=${l.entitaId} tipo=${det.tipo} giocatore=${det.giocatoreNome || '—'} rimborso=${det.quotazioneAccredito || '—'} @ ${l.createdAt}`);
  }
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
