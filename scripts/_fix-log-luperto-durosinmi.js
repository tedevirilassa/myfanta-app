'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

// Log contratto mancanti:
// id=3759 Luperto  sfId=30 crediti 322.68→326.68 rimborso 4  @ 2026-07-04T12:11:56.274Z
// id=3757 Durosinmi sfId=30 crediti 308.68→315.68 rimborso 7  @ 2026-07-04T12:10:51.405Z
const MANCANTI = [
  { contrattoLogId: 3759, giocatoreNome: 'Sebastiano Luperto',  sfId: 30, creditiPre: 322.68, creditiPost: 326.68, rimborso: 4,   ts: '2026-07-04T12:11:56.274Z', adminId: null },
  { contrattoLogId: 3757, giocatoreNome: 'Rafiu Durosinmi',     sfId: 30, creditiPre: 308.68, creditiPost: 315.68, rimborso: 7,   ts: '2026-07-04T12:10:51.405Z', adminId: null },
];

async function main() {
  for (const m of MANCANTI) {
    // Recupera adminId dal log contratto
    const cLog = await prisma.log.findUnique({ where: { id: m.contrattoLogId }, select: { adminId: true } });
    const adminId = cLog?.adminId ?? null;

    await prisma.log.create({
      data: {
        azione:    'UPDATE',
        entita:    'situazione_finanziaria',
        entitaId:  m.sfId,
        dettaglio: JSON.stringify({
          tipo:                'fine-stagione-svincolo',
          motivo:              'inattivo',
          giocatoreNome:       m.giocatoreNome,
          quotazioneAccredito: m.rimborso,
          pre:  { crediti: m.creditiPre,  stipendi: null, valoreRose: null },
          post: { crediti: m.creditiPost, stipendi: null, valoreRose: null },
        }),
        adminId,
        createdAt: new Date(m.ts),
      },
    });
    console.log(`Creato log SF: ${m.giocatoreNome} rimborso=${m.rimborso}`);
  }
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
