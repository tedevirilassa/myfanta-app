require('dotenv').config();
const p = require('../src/lib/prisma');
(async () => {
  const dups = await p.$queryRawUnsafe(
    'SELECT "fantaTeamId", "giocatoreId", COUNT(*) as n FROM rosa_giocatori GROUP BY "fantaTeamId", "giocatoreId" HAVING COUNT(*) > 1'
  );
  console.log('Duplicati (fantaTeamId, giocatoreId):', dups.length > 0 ? JSON.stringify(dups, null, 2) : 'nessuno');
  await p.$disconnect();
})().catch(e => { console.error(e.message); process.exit(1); });
