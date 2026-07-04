'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  const user = await prisma.user.findUnique({
    where: { id: 2 },
    select: { id: true, email: true, notifBanner: true, notifEmail: true }
  });
  console.log('Preferenze userId 2:', JSON.stringify(user));

  const rows = await prisma.notificaBanner.findMany({
    where: { letta: false },
    orderBy: { createdAt: 'desc' }
  });
  console.log('Notifiche non lette:', JSON.stringify(rows, null, 2));
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
