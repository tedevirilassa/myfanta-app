'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

// Testa SOLO il create rosaGiocatore per il primo caso problematico (Baturina #3)
async function main() {
  // #3 Martin Baturina: seller=8 (Raglio del Ciuccio), buyer=4 (Como Supersonics), giocatoreId=237
  const t = { id: 3, giocatoreId: 237, fantaTeamMittenteId: 4, fantaTeamRiceventeId: 8, categoriaProposta: 'InRosa' };

  // Verifica rosa esistente
  const esistente = await prisma.rosaGiocatore.findFirst({
    where: { fantaTeamId: t.fantaTeamMittenteId, giocatoreId: t.giocatoreId },
  });
  console.log('Rosa buyer già esistente?', esistente ? JSON.stringify(esistente) : 'NO');

  // Tenta il create direttamente (fuori da tx) per isolare l'errore
  try {
    const r = await prisma.rosaGiocatore.create({
      data: {
        fantaTeamId: t.fantaTeamMittenteId,
        giocatoreId: t.giocatoreId,
        categoria:   t.categoriaProposta || 'InRosa',
      },
    });
    console.log('Create OK:', JSON.stringify(r));
    // Rollback manuale
    await prisma.rosaGiocatore.delete({ where: { id: r.id } });
    console.log('(riga di test rimossa)');
  } catch (e) {
    console.error('Create FALLITO:', e.code, e.message);
    console.error('Meta:', JSON.stringify(e.meta));
  }
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
