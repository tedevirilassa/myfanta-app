'use strict';
require('dotenv').config();
const prisma = require('./src/lib/prisma');
const { getRemainingContractYears } = require('./src/utils/contractUtils');

(async () => {
  try {
    const ft = await prisma.fantaTeam.findUnique({
      where: { id: 2 },
      include: {
        user: { select: { id: true, nickname: true, email: true } },
        contratti: { where: { valido: true }, include: { giocatore: true } },
        rosaGiocatori: { select: { giocatoreId: true, categoria: true } },
      },
    });
    console.log('user:', JSON.stringify(ft?.user));
    console.log('contratti count:', ft?.contratti?.length);

    const rosaMap = {};
    ft.rosaGiocatori.forEach(r => { rosaMap[r.giocatoreId] = r.categoria; });

    const giocatori = ft.contratti.map(c => {
      const anni = getRemainingContractYears(c.dataFine);
      return {
        id: c.giocatore.id,
        contrattoId: c.id,
        nome: c.giocatore.nome,
        anniContratto: anni != null ? anni : c.durataContratto,
        tipo: c.tipo,
        dataFine: c.dataFine || null,
        categoria: rosaMap[c.giocatore.id] || 'InRosa',
        stipendio: c.importoOperazione ? +c.importoOperazione : 0,
      };
    });
    console.log('Giocatori sample:', JSON.stringify(giocatori.slice(0, 2)));
    console.log('✅ Query OK');
  } catch (e) {
    console.error('❌ Error:', e.message);
    console.error(e.stack);
  } finally {
    await prisma.$disconnect();
  }
})();
