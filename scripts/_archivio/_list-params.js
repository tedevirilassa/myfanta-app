'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  const params = await prisma.parametro.findMany({ orderBy: { chiave: 'asc' } });
  for (const p of params) {
    const val = p.valore ? p.valore.substring(0, 100) : '(null)';
    console.log(`${p.chiave} = ${val}`);
  }
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
