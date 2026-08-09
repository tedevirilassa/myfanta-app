'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  const rows = await prisma.trattativaMercato.findMany({
    where: { stato: 'COMPLETED_DEFERRED' },
    select: { id: true, giocatoreId: true, fantaTeamMittenteId: true, categoriaProposta: true },
  });
  rows.forEach(t => console.log(JSON.stringify(t)));
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
