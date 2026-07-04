'use strict';
/**
 * Crea retroattivamente i log su situazione_finanziaria per tutti i svincoli
 * di tipo "svincolo-giocatore-inattivo" che non hanno già un log SF associato.
 * Uso: node scripts/_retro-log-svincoli.js [--apply]
 */
require('dotenv').config();
const prisma  = require('../src/lib/prisma');

const DRY_RUN = !process.argv.includes('--apply');

async function main() {
  // Tutti i log di svincolo inattivo
  const logsContratto = await prisma.log.findMany({
    where: { entita: 'contratto', azione: 'DELETE' },
    orderBy: { createdAt: 'asc' },
  });

  const svincoliLogs = logsContratto.filter(l => {
    try { return JSON.parse(l.dettaglio || '{}').tipo === 'svincolo-giocatore-inattivo'; }
    catch { return false; }
  });

  console.log(`Trovati ${svincoliLogs.length} log svincolo su contratto`);
  if (DRY_RUN) console.log('[DRY-RUN] Nessuna modifica applicata.\n');

  let creati = 0;
  let saltati = 0;

  for (const l of svincoliLogs) {
    const det = JSON.parse(l.dettaglio);
    const { giocatoreNome, rimborso, sfAggiornata } = det;

    if (!sfAggiornata || !sfAggiornata.sfId) {
      console.log(`  SKIP (no sfAggiornata): ${giocatoreNome}`);
      saltati++;
      continue;
    }

    const sfId       = sfAggiornata.sfId;
    const creditiPre = sfAggiornata.crediti?.prima;
    const creditiPost= sfAggiornata.crediti?.dopo;

    // Controlla se esiste già un log SF per questo svincolo (stesso sfId + stesso giocatore nel dettaglio)
    const esistente  = await prisma.log.findFirst({
      where: {
        entita:   'situazione_finanziaria',
        entitaId: sfId,
        dettaglio: { contains: giocatoreNome },
      },
    });

    if (esistente) {
      console.log(`  SKIP (log già presente): ${giocatoreNome}`);
      saltati++;
      continue;
    }

    console.log(`  CREATE SF log: ${giocatoreNome} | sfId=${sfId} | crediti ${creditiPre} → ${creditiPost} | rimborso ${rimborso}`);

    if (!DRY_RUN) {
      await prisma.log.create({
        data: {
          azione:   'UPDATE',
          entita:   'situazione_finanziaria',
          entitaId: sfId,
          dettaglio: JSON.stringify({
            tipo:                'fine-stagione-svincolo',
            motivo:              'inattivo',
            giocatoreNome,
            quotazioneAccredito: rimborso,
            pre:  { crediti: creditiPre,  stipendi: null, valoreRose: null },
            post: { crediti: creditiPost, stipendi: null, valoreRose: null },
          }),
          adminId:   l.adminId,
          createdAt: l.createdAt, // stessa data del log contratto
        },
      });
    }
    creati++;
  }

  console.log(`\nTotale: ${creati} log SF ${DRY_RUN ? 'da creare (dry-run)' : 'creati'}, ${saltati} saltati.`);
  if (DRY_RUN) console.log('Riesegui con --apply per applicare.');
}

main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
