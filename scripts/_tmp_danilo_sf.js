require('dotenv').config();
const {PrismaClient}=require('@prisma/client');
const {PrismaPg}=require('@prisma/adapter-pg');
const {Pool}=require('pg');
const pool=new Pool({connectionString:process.env.DATABASE_URL});
const prisma=new PrismaClient({adapter:new PrismaPg(pool)});

async function main(){
  // Trova il team di Danilo
  const user = await prisma.user.findFirst({
    where:{ nickname:{ contains:'Danilo', mode:'insensitive' }},
    include:{ fantaTeam:true }
  });
  if(!user){ console.log('Danilo non trovato'); return; }
  const ft = user.fantaTeam;
  const sf = await prisma.situazioneFinanziaria.findFirst({ where:{ fantaTeamId: ft.id }, orderBy:{ updatedAt:'desc' } });
  console.log(`Team: ${ft.nome} | SF attuale: crediti=${Number(sf.crediti)} patrimonio=${Number(sf.patrimonio)} stipendi=${Number(sf.stipendi)}`);

  // Log azioni dell'asta 13 agosto per questo team
  const logs = await prisma.log.findMany({
    where:{
      createdAt:{ gte: new Date('2026-08-12'), lte: new Date('2026-08-15') },
      dettaglio:{ contains: ft.id.toString() }
    },
    orderBy:{ createdAt:'asc' }
  });
  console.log(`\nLog azioni (12-15 ago) con fantaTeamId ${ft.id}: ${logs.length}`);
  logs.forEach(l=>{
    const det = (() => { try{ return JSON.parse(l.dettaglio); }catch{ return {}; } })();
    if(det.fantaTeamId === ft.id || String(l.dettaglio).includes('"fantaTeamId":'+ft.id)){
      console.log(`  [${l.createdAt.toISOString().slice(0,19)}] ${l.azione} ${l.entita}`);
      if(det.sfPre) console.log(`    sfPre:  crediti=${det.sfPre.crediti} patrimonio=${det.sfPre.patrimonio}`);
      if(det.sfPost) console.log(`    sfPost: crediti=${det.sfPost.crediti} patrimonio=${det.sfPost.patrimonio}`);
      if(det.cTot) console.log(`    cTot=${det.cTot} offerta=${det.prezzoAcquisto} stipendio=${det.stipendio}`);
    }
  });

  // Proposte asta per Danilo
  const proposte = await prisma.propostaContrattoAsta.findMany({
    where:{ fantaTeamId: ft.id },
    include:{ giocatore:{ select:{ nome:true, valore:true }}},
    orderBy:{ createdAt:'desc' },
  });
  console.log(`\nProposte asta per ${ft.nome}:`);
  proposte.forEach(p=> console.log(`  [${p.status}] ${p.giocatore.nome} | offerta=${Number(p.offerta)} stipendio=${Number(p.stipendio)} cTot=${Number(p.costoTotale)} auctionDate=${p.auctionDate.toISOString().split('T')[0]}`));
}
main().catch(e=>console.error(e.message)).finally(()=>prisma.$disconnect().then(()=>pool.end()));
