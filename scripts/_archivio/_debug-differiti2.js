'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  const pendenti = await prisma.trattativaMercato.findMany({
    where: { stato: 'COMPLETED_DEFERRED' },
    include: {
      giocatore:          { select: { id: true, nome: true, active: true, squadra: true } },
      fantaTeamMittente:  { select: { id: true, nome: true } },
      fantaTeamRicevente: { select: { id: true, nome: true } },
    },
  });

  for (const t of pendenti) {
    const gId = t.giocatoreId;
    const rosaEntries = await prisma.rosaGiocatore.findMany({
      where: { giocatoreId: gId },
      include: { fantaTeam: { select: { nome: true } } },
    });
    const contrattiValidi = await prisma.contratto.findMany({
      where: { giocatoreId: gId, valido: true },
      include: { fantaTeam: { select: { nome: true } } },
    });
    const contrattoNuovo = t.contrattoNuovoId
      ? await prisma.contratto.findUnique({ where: { id: t.contrattoNuovoId }, select: { id: true, valido: true, tipo: true, fantaTeamId: true } })
      : null;

    console.log(`\n#${t.id} ${t.giocatore.nome} (active=${t.giocatore.active}, squadra=${t.giocatore.squadra})`);
    console.log(`  Seller: ${t.fantaTeamRicevente.nome} (id=${t.fantaTeamRiceventeId})`);
    console.log(`  Buyer:  ${t.fantaTeamMittente.nome}  (id=${t.fantaTeamMittenteId})`);
    console.log(`  Rosa entries: ${rosaEntries.map(r => `${r.fantaTeam.nome}(id=${r.fantaTeamId})`).join(', ') || 'NONE'}`);
    console.log(`  Contratti validi: ${contrattiValidi.map(c => `${c.fantaTeam.nome}(id=${c.fantaTeamId})`).join(', ') || 'NONE'}`);
    console.log(`  Contratto nuovo #${t.contrattoNuovoId}: ${JSON.stringify(contrattoNuovo)}`);

    // Verifica se il player è già nella rosa del buyer (causa unique violation)
    const alreadyInBuyer = rosaEntries.some(r => r.fantaTeamId === t.fantaTeamMittenteId);
    if (alreadyInBuyer) console.log(`  ⚠️ GIOCATORE GIÀ NELLA ROSA DEL BUYER → unique constraint violation!`);

    const inSeller = rosaEntries.some(r => r.fantaTeamId === t.fantaTeamRiceventeId);
    if (!inSeller) console.log(`  ⚠️ GIOCATORE NON NELLA ROSA DEL SELLER`);
  }
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
