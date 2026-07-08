/**
 * Ripristina il vincolo UNIQUE (fantaTeamId, giocatoreId) su rosa_giocatori,
 * necessario per l'upsert Prisma nel flusso proposte-asta.
 *
 * Il DB aveva solo (fantaTeamId, giocatoreId, stagione) — constraint errato/drifted.
 * Lo schema Prisma definisce @@unique([fantaTeamId, giocatoreId]).
 */
require('dotenv').config();
const p = require('../src/lib/prisma');

(async () => {
  console.log('Aggiunta UNIQUE INDEX (fantaTeamId, giocatoreId) su rosa_giocatori...');
  await p.$executeRawUnsafe(
    'CREATE UNIQUE INDEX IF NOT EXISTS "rosa_giocatori_fantaTeamId_giocatoreId_key" ON rosa_giocatori ("fantaTeamId", "giocatoreId")'
  );
  console.log('✅ Indice creato (o già esistente).');

  const r = await p.$queryRawUnsafe(
    "SELECT indexname FROM pg_indexes WHERE tablename = 'rosa_giocatori' ORDER BY indexname"
  );
  console.log('Indici presenti:', r.map(x => x.indexname).join(', '));

  await p.$disconnect();
})().catch(e => { console.error('❌', e.message); process.exit(1); });
