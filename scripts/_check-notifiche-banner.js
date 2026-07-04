'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  const rows = await prisma.notificaBanner.findMany({ where: { letta: false }, orderBy: { createdAt: 'desc' } });
  console.log('Notifiche non lette:', JSON.stringify(rows, null, 2));
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
