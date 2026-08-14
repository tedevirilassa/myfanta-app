require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

async function main() {
  const r = await prisma.situazioneFinanziaria.findMany({
    select: { nomePresidente: true, fantaTeamId: true },
    orderBy: { fantaTeamId: 'asc' },
  });
  r.forEach(x => console.log(x.fantaTeamId, '|', x.nomePresidente));
}
main().catch(console.error).finally(() => prisma.$disconnect());
