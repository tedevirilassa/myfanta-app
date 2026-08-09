'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  const count = await prisma.movimentoFinanziario.count();
  console.log(`Totale righe in movimenti_finanziari: ${count}`);

  // Cerca anche nei log di fine stagione step2B
  const logsStep2B = await prisma.log.count({
    where: { dettaglio: { contains: 'step2B' } },
  });
  console.log(`Log Step2B presenti: ${logsStep2B}`);

  // Contratti pluriennali che avrebbero dovuto pagare stipendio
  const pluriennali = await prisma.contratto.findMany({
    where: { tipo: 'Acquisto', valido: true },
    include: {
      giocatore: { select: { nome: true } },
      fantaTeam:  { include: { user: { select: { nickname: true } } } },
    },
    orderBy: { importoOperazione: 'desc' },
  });
  console.log(`\nContratti Acquisto validi: ${pluriennali.length}`);
  let totale = 0;
  for (const c of pluriennali) {
    const stip = Number(c.importoOperazione || 0);
    totale += stip;
    if (stip > 0) {
      console.log(`  ${c.giocatore.nome} | stip ${stip} M | team ${c.fantaTeam.nome} | fine ${c.dataFine}`);
    }
  }
  console.log(`\nTotale stipendi da addebitare (se Step2B girasse ora): ${totale.toFixed(2)} M`);
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
