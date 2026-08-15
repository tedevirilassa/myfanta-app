require('dotenv').config();
const {PrismaClient}=require('@prisma/client');
const {PrismaPg}=require('@prisma/adapter-pg');
const {Pool}=require('pg');
const pool=new Pool({connectionString:process.env.DATABASE_URL});
const prisma=new PrismaClient({adapter:new PrismaPg(pool)});
async function main(){
  const g=await prisma.giocatore.findFirst({where:{nome:{contains:'Bakola',mode:'insensitive'}},include:{nominations:{orderBy:{createdAt:'desc'},take:5},contratti:{where:{valido:true}}}});
  if(!g){console.log('Non trovato'); return;}
  console.log('Nome:',g.nome,'availability:',g.availability,'contratti validi:',g.contratti.length);
  g.nominations.forEach(n=>console.log('Nom:',n.status,String(n.auctionDate)));
}
main().catch(e=>console.error(e.message)).finally(()=>prisma.$disconnect().then(()=>pool.end()));
