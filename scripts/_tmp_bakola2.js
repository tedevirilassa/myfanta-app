require('dotenv').config();
const {PrismaClient}=require('@prisma/client');
const {PrismaPg}=require('@prisma/adapter-pg');
const {Pool}=require('pg');
const pool=new Pool({connectionString:process.env.DATABASE_URL});
const prisma=new PrismaClient({adapter:new PrismaPg(pool)});
async function main(){
  const props=await prisma.propostaContrattoAsta.findMany({
    where:{giocatore:{nome:{contains:'Bakola',mode:'insensitive'}}},
    include:{giocatore:{select:{nome:true}},fantaTeam:{select:{nome:true}}}
  });
  console.log('Proposte Bakola:', props.length);
  props.forEach(p=>console.log(' Status:',p.status,'Team:',p.fantaTeam?.nome,'Offerta:',Number(p.offerta)));
}
main().catch(e=>console.error(e.message)).finally(()=>prisma.$disconnect().then(()=>pool.end()));
