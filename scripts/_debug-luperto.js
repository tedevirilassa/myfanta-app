'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  // Tutti i log SF per sfId=30
  const logs = await prisma.log.findMany({
    where: { entita: 'situazione_finanziaria', entitaId: 30 },
    orderBy: { createdAt: 'desc' },
  });
  console.log(`Log SF sfId=30: ${logs.length}`);
  for (const l of logs) {
    let det = {};
    try { det = JSON.parse(l.dettaglio || '{}'); } catch {}
    console.log(`  [id=${l.id}] tipo=${det.tipo} giocatore=${det.giocatoreNome || '—'} rimborso=${det.quotazioneAccredito ?? '—'} @ ${new Date(l.createdAt).toISOString()}`);
  }

  // Cerca anche log contratto per Luperto e Durosinmi
  console.log('\n--- Log contratto DELETE per Luperto/Durosinmi ---');
  const cLogs = await prisma.log.findMany({
    where: { entita: 'contratto', azione: 'DELETE' },
    orderBy: { createdAt: 'desc' },
  });
  const target = cLogs.filter(l => {
    try {
      const d = JSON.parse(l.dettaglio || '{}');
      return ['Luperto', 'Durosinmi'].some(n => (d.giocatoreNome || '').includes(n));
    } catch { return false; }
  });
  for (const l of target) {
    const det = JSON.parse(l.dettaglio);
    console.log(`  [id=${l.id}] ${det.giocatoreNome} sfId=${det.sfAggiornata?.sfId} @ ${new Date(l.createdAt).toISOString()}`);
    // Cerca SF log vicino
    const t = new Date(l.createdAt);
    const sfLog = await prisma.log.findFirst({
      where: {
        entita: 'situazione_finanziaria',
        entitaId: det.sfAggiornata?.sfId,
        createdAt: { gte: new Date(t - 60000), lte: new Date(t.getTime() + 60000) }
      }
    });
    console.log(`    SF log vicino: ${sfLog ? `id=${sfLog.id} @ ${new Date(sfLog.createdAt).toISOString()}` : 'NESSUNO'}`);
  }
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
