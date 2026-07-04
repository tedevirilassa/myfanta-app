'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  const r = await prisma.notificaBanner.updateMany({
    where: { href: '/fanta/riepilogo' },
    data:  { href: '/fanta/movimenti' },
  });
  console.log(`Aggiornate ${r.count} notifiche: href → /fanta/movimenti`);
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
