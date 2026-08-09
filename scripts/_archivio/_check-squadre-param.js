'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  // Cerca il parametro squadre serie A
  const params = await prisma.parametro.findMany({
    where: { chiave: { contains: 'squadr', mode: 'insensitive' } },
    orderBy: { chiave: 'asc' }
  });
  console.log('Parametri squadre:', JSON.stringify(params, null, 2));
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
