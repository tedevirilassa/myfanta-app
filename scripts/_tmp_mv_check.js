require('dotenv').config();
const {PrismaClient}=require('@prisma/client');
const {PrismaPg}=require('@prisma/adapter-pg');
const {Pool}=require('pg');
const pool=new Pool({connectionString:process.env.DATABASE_URL});
const prisma=new PrismaClient({adapter:new PrismaPg(pool)});

async function main(){
  const user=await prisma.user.findFirst({where:{nickname:{contains:'Danilo',mode:'insensitive'}},include:{fantaTeam:true}});
  const ft=user.fantaTeam;
  const sf=await prisma.situazioneFinanziaria.findFirst({where:{fantaTeamId:ft.id}});

  // I 3 movimenti P2P di agosto
  const movs=await prisma.movimentoFinanziario.findMany({
    where:{ sfId:sf.id, createdAt:{ gte:new Date('2026-08-09'), lte:new Date('2026-08-11') }},
    orderBy:{ createdAt:'asc' }
  });
  console.log('P2P movimenti:');
  movs.forEach(m=>console.log(`  [${m.causale}] importo=${Number(m.importo)} creditiPre=${m.creditiPre} creditiPost=${m.creditiPost} contesto=${m.contesto}`));

  // Tutti i src che potrebbero dare "stima" nel view (log sf senza sfPre/sfPost)
  const logsSf=await prisma.log.findMany({
    where:{ entita:'situazione_finanziaria', createdAt:{ gte:new Date('2026-08-01') }},
    orderBy:{ createdAt:'asc' },
    take:20
  });
  console.log('\nLog situazione_finanziaria recenti:');
  logsSf.forEach(l=>{
    let det={}; try{ det=JSON.parse(l.dettaglio||'{}'); }catch{}
    const hasSfPre = !!(det.sfPre||det.prima);
    console.log(`  [${l.createdAt.toISOString().slice(0,10)}] ${l.azione} | tipo=${det.tipo||det.operazione||'?'} hasSfPre=${hasSfPre}`);
  });
}
main().catch(e=>console.error(e.message)).finally(()=>prisma.$disconnect().then(()=>pool.end()));
