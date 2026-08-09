'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  const rows = await prisma.$queryRaw`SELECT stagione, COUNT(*)::int AS n FROM rosa_giocatori GROUP BY stagione ORDER BY n DESC LIMIT 5`;
  console.log('Valori stagione in rosa_giocatori:');
  rows.forEach(r => console.log(` stagione="${r.stagione}" → ${r.n} righe`));

  // Colonne della tabella
  const cols = await prisma.$queryRaw`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name='rosa_giocatori' ORDER BY ordinal_position`;
  console.log('\nColonne rosa_giocatori:');
  cols.forEach(c => console.log(` ${c.column_name}: ${c.data_type} nullable=${c.is_nullable} default=${c.column_default}`));
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
