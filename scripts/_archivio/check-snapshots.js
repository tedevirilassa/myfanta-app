require('dotenv').config();
const {PrismaClient}=require('@prisma/client');
const {PrismaPg}=require('@prisma/adapter-pg');
const {Pool}=require('pg');
const pool=new Pool({connectionString:process.env.DATABASE_URL});
const prisma=new PrismaClient({adapter:new PrismaPg(pool)});
async function m(){
  const total = await prisma.snapshotFinanziario.count();
  const byTrigger = await prisma.snapshotFinanziario.groupBy({by:['trigger'],_count:{id:true}});
  console.log('Totale snapshot:', total);
  byTrigger.forEach(r=>console.log(' trigger:', r.trigger, '→', r._count.id));

  const riga = await prisma.snapshotFinanziarioRiga.findFirst({
    where:{snapshot:{trigger:'storico'}},
    select:{nomePresidente:true,fantaTeamId:true,sfId:true,patrimonio:true}
  });
  console.log('Esempio riga storica → nomePresidente:', riga?.nomePresidente, '| fantaTeamId:', riga?.fantaTeamId, '| sfId:', riga?.sfId, '| patrimonio:', riga?.patrimonio?.toString());

  const sf = await prisma.situazioneFinanziaria.findMany({select:{nomePresidente:true},orderBy:{nomePresidente:'asc'}});
  console.log('nomePresidente attuali:', sf.map(x=>x.nomePresidente).join(', '));
}
m().catch(console.error).finally(()=>prisma.$disconnect());
