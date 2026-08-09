'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');
const { getNotifiche } = require('../src/services/notifiche.service');

async function main() {
  const user = await prisma.user.findUnique({
    where: { id: 2 },
    include: { fantaTeam: true },
  });
  console.log('user.id:', user.id, '| notifBanner:', user.notifBanner, '| fantaTeam:', user.fantaTeam?.nome);

  const result = await getNotifiche(user);
  console.log('\ngetNotifiche result:');
  console.log('  count:', result.count);
  console.log('  items:', JSON.stringify(result.items, null, 2));
}
main().catch(e => console.error('ERRORE:', e.message)).finally(() => prisma.$disconnect());
