/**
 * Corregge il Log.dettaglio per l'asta-proposta di Muharemovic (Como Supersonics)
 * dopo che la SF è già stata corretta: aggiorna stipendio, cTot e sfPost nel JSON.
 */
require('dotenv').config();
const prisma = require('../src/lib/prisma');

const GIOCATORE_ID   = 513; // Tarik Muharemovic
const STIPENDIO_NEW  = 2.50;
const CTOT_NEW       = 30.10;
const DELTA_STIP     = 0.26; // vecchio - nuovo (2.76 - 2.50)

(async () => {
  // Trova il log asta-proposta per Muharemovic
  const logs = await prisma.log.findMany({
    where: { entita: 'proposta_contratto_asta', azione: 'CREATE' },
    orderBy: { id: 'desc' },
  });

  let target = null;
  for (const l of logs) {
    let det = {};
    try { det = JSON.parse(l.dettaglio || '{}'); } catch { continue; }
    if (det.tipo === 'asta-proposta' && det.giocatoreId === GIOCATORE_ID) {
      target = { log: l, det };
      break;
    }
  }

  if (!target) { console.error('Log non trovato'); process.exit(1); }

  const { log, det } = target;
  console.log('Log trovato id:', log.id);
  console.log('Dettaglio PRE:', { stipendio: det.stipendio, cTot: det.cTot, sfPost: det.sfPost });

  // Calcola nuovi valori
  const nuovoDet = { ...det };
  nuovoDet.stipendio = STIPENDIO_NEW;
  nuovoDet.cTot      = CTOT_NEW;
  nuovoDet.sfPost = {
    crediti:    Math.round((det.sfPost.crediti    + DELTA_STIP) * 100) / 100,
    patrimonio: Math.round((det.sfPost.patrimonio + DELTA_STIP) * 100) / 100,
    stipendi:   Math.round((det.sfPost.stipendi   - DELTA_STIP) * 100) / 100,
  };
  // Aggiorna rollbackSQL con i valori PRE corretti (sfPre non cambia)
  nuovoDet.rollbackSQL = `UPDATE situazione_finanziaria SET crediti=${det.sfPre.crediti}, patrimonio=${det.sfPre.patrimonio}, stipendi=${det.sfPre.stipendi} WHERE id=${det.sfId};`;

  console.log('Dettaglio POST:', { stipendio: nuovoDet.stipendio, cTot: nuovoDet.cTot, sfPost: nuovoDet.sfPost });

  await prisma.log.update({
    where: { id: log.id },
    data:  { dettaglio: JSON.stringify(nuovoDet) },
  });
  console.log('✅ Log aggiornato');

  await prisma.$disconnect();
})().catch(e => { console.error('ERRORE:', e.message); process.exit(1); });
