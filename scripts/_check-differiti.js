'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  const pendenti = await prisma.trattativaMercato.findMany({
    where: { stato: 'COMPLETED_DEFERRED' },
    include: {
      giocatore:          { select: { nome: true } },
      fantaTeamMittente:  { select: { nome: true } },
      fantaTeamRicevente: { select: { nome: true } },
    },
    orderBy: { createdAt: 'asc' },
  });

  const oggi  = new Date();
  const mm    = oggi.getMonth() + 1;
  const yyyy  = oggi.getFullYear();
  const oggiDate = new Date(yyyy, mm - 1, 1);

  console.log(`Oggi: ${mm.toString().padStart(2,'0')}-${yyyy}  (${pendenti.length} COMPLETED_DEFERRED totali)\n`);

  for (const t of pendenti) {
    const [tmm, tyyyy] = (t.dataDecorrenza || '').split('-').map(Number);
    const decDate = tmm && tyyyy ? new Date(tyyyy, tmm - 1, 1) : null;
    const scaduto = decDate && oggiDate >= decDate;
    console.log(`#${t.id} ${t.giocatore.nome}`);
    console.log(`  Da: ${t.fantaTeamRicevente.nome} → A: ${t.fantaTeamMittente.nome}`);
    console.log(`  Decorrenza: ${t.dataDecorrenza}  |  Importo: ${t.importoOfferta}`);
    console.log(`  contrattoNuovoId: ${t.contrattoNuovoId ?? 'NULL'}`);
    console.log(`  → ${scaduto ? '✅ DA ATTIVARE' : '⏳ non ancora scaduto'}\n`);
  }
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
