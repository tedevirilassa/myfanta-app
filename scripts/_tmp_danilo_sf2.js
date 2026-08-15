require('dotenv').config();
const {PrismaClient}=require('@prisma/client');
const {PrismaPg}=require('@prisma/adapter-pg');
const {Pool}=require('pg');
const pool=new Pool({connectionString:process.env.DATABASE_URL});
const prisma=new PrismaClient({adapter:new PrismaPg(pool)});

async function main(){
  const user=await prisma.user.findFirst({where:{nickname:{contains:'Danilo',mode:'insensitive'}},include:{fantaTeam:true}});
  const ft=user.fantaTeam;
  console.log('Team:', ft.nome, '| fantaTeamId:', ft.id);

  // Movimenti finanziari recenti
  const movimenti=await prisma.movimentoFinanziario.findMany({
    where:{ fantaTeamId: ft.id, createdAt:{ gte: new Date('2026-08-01') }},
    orderBy:{ createdAt:'asc' }
  });
  console.log(`\nMovimenti finanziari da ago 2026: ${movimenti.length}`);
  movimenti.forEach(m=>console.log(`  [${m.createdAt.toISOString().slice(0,10)}] ${m.causale} | delta crediti=${Number(m.deltaCrediti)} delta patrimonio=${Number(m.deltaPatrimonio)}`));

  // Log asta-proposta per questo team (senza filtro data)
  const logs=await prisma.log.findMany({
    where:{ azione:'CREATE', entita:'proposta_contratto_asta', createdAt:{ gte: new Date('2026-08-01') }},
    orderBy:{ createdAt:'asc' }
  });
  console.log(`\nLog asta-proposta da ago 2026: ${logs.length}`);
  for(const l of logs){
    let det; try{ det=JSON.parse(l.dettaglio); }catch{ continue; }
    if(det.fantaTeamId===ft.id){
      console.log(`  [${l.createdAt.toISOString().slice(0,10)}] ${det.giocatoreNome}`);
      if(det.sfPre) console.log(`    PRE:  crediti=${det.sfPre.crediti} patrimonio=${det.sfPre.patrimonio}`);
      if(det.sfPost) console.log(`    POST: crediti=${det.sfPost.crediti} patrimonio=${det.sfPost.patrimonio}`);
      console.log(`    offerta=${det.prezzoAcquisto} stipendio=${det.stipendio} cTot=${det.cTot}`);
    }
  }
}
main().catch(e=>console.error(e.message)).finally(()=>prisma.$disconnect().then(()=>pool.end()));
