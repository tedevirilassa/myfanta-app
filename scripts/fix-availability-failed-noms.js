// scripts/fix-availability-failed-noms.js
// Resets availability to 'available' for players whose last nomination is FAILED
// (not COMPLETED) and have no active contract. Fixes the Bakola-type bug.
'use strict';

require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const { PrismaPg }     = require('@prisma/adapter-pg');
const { Pool }         = require('pg');

const pool   = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

async function main() {
  // Giocatori con availability='nominated' ma senza nomination PENDING o COMPLETED
  // e senza contratto valido → devono tornare 'available'
  const bloccati = await prisma.giocatore.findMany({
    where: {
      availability: 'nominated',
      contratti:    { none: { valido: true } },
      nominations:  { none: { status: { in: ['PENDING', 'COMPLETED'] } } },
    },
    select: { id: true, nome: true },
  });

  if (!bloccati.length) {
    console.log('Nessun giocatore da fixare.');
    return;
  }

  console.log(`Giocatori bloccati (${bloccati.length}):`);
  bloccati.forEach(g => console.log(`  - [${g.id}] ${g.nome}`));

  const ids = bloccati.map(g => g.id);
  const { count } = await prisma.giocatore.updateMany({
    where: { id: { in: ids } },
    data:  { availability: 'available' },
  });

  console.log(`\n✅ Reset availability → 'available' per ${count} giocatori.`);
}

main()
  .catch(e => { console.error('❌', e.message); process.exit(1); })
  .finally(() => prisma.$disconnect().then(() => pool.end()));
