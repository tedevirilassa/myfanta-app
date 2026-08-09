'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  // Query attuale (con timezone fix)
  const r1 = await prisma.$queryRaw`
    SELECT DISTINCT DATE("createdAt" AT TIME ZONE 'Europe/Rome')::text AS data
    FROM quotazioni
    ORDER BY data DESC
    LIMIT 5
  `;
  console.log('Query con timezone fix:', JSON.stringify(r1));

  // Query originale (senza timezone)
  const r2 = await prisma.$queryRaw`
    SELECT DISTINCT DATE("createdAt")::text AS data
    FROM quotazioni
    ORDER BY data DESC
    LIMIT 5
  `;
  console.log('Query senza timezone:  ', JSON.stringify(r2));

  // Conta quotazioni create oggi (UTC)
  const r3 = await prisma.$queryRaw`
    SELECT COUNT(*) AS cnt, MAX("createdAt") AS ultima
    FROM quotazioni
    WHERE "createdAt" >= NOW() - INTERVAL '24 hours'
  `;
  console.log('Quotazioni ultime 24h:', JSON.stringify(r3));
}

main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());

