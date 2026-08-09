'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');
(async () => {
  const r = await prisma.contratto.update({ where: { id: 275 }, data: { provenienza: 'Andrea' } });
  console.log(`Contratto #${r.id} provenienza → ${r.provenienza}`);
  await prisma.$disconnect();
})().catch(e => { console.error(e); process.exit(1); });
