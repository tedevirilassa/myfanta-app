'use strict';
/**
 * Simula lo svincolo di Marco Palestra (dry-run, nessuna modifica al DB).
 * Replica la logica di approveSvincoliInattivi.
 */
require('dotenv').config();
const prisma = require('../src/lib/prisma');

const CONTRATTO_ID = 262; // contratto Palestra - La Banda del Gobbo

async function main() {
  const c = await prisma.contratto.findUnique({
    where: { id: CONTRATTO_ID },
    include: {
      giocatore: true,
      fantaTeam: { include: { user: true } },
    },
  });

  if (!c)        { console.log('Contratto non trovato'); return; }
  if (!c.valido) { console.log('Contratto già scaduto'); return; }
  if (c.giocatore.active) { console.log('Giocatore ancora attivo — svincolo non applicabile'); return; }

  // Protezione U21
  const isU21 = await prisma.rosaGiocatore.findFirst({
    where: { fantaTeamId: c.fantaTeamId, giocatoreId: c.giocatoreId, categoria: 'U21' },
  });
  if (isU21) { console.log('Giocatore in slot U21: contratto protetto, svincolo bloccato'); return; }

  const isAcquisto = c.tipo === 'Acquisto';
  const rimborso   = isAcquisto && c.giocatore.valore ? Number(c.giocatore.valore) : 0;

  // SF target
  const sf = await prisma.situazioneFinanziaria.findFirst({
    where: { fantaTeamId: c.fantaTeam.id },
  });

  console.log('═══════════════════════════════════════');
  console.log('SIMULAZIONE SVINCOLO (DRY-RUN)');
  console.log('═══════════════════════════════════════');
  console.log(`Giocatore    : ${c.giocatore.nome} (id ${c.giocatore.id})`);
  console.log(`Squadra TM   : ${c.giocatore.squadra}`);
  console.log(`Active       : ${c.giocatore.active}`);
  console.log(`Ruolo        : ${c.giocatore.ruolo}`);
  console.log(`Valore TM    : ${c.giocatore.valore} Mln€`);
  console.log('───────────────────────────────────────');
  console.log(`Contratto id : ${c.id}`);
  console.log(`Tipo         : ${c.tipo}`);
  console.log(`DataStipula  : ${c.dataStipula}`);
  console.log(`DataFine     : ${c.dataFine}`);
  console.log(`Durata       : ${c.durataContratto} anni`);
  console.log(`FantaTeam    : ${c.fantaTeam.nome} (id ${c.fantaTeamId})`);
  console.log('───────────────────────────────────────');
  console.log(`Tipo op.     : svincolo-giocatore-inattivo`);
  console.log(`contratto.valido : true → false`);
  if (isAcquisto && rimborso > 0) {
    if (sf) {
      const creditiDopo    = Math.round((Number(sf.crediti)    + rimborso) * 100) / 100;
      const patrimonioDopo = Math.round((Number(sf.patrimonio) + rimborso) * 100) / 100;
      console.log(`Rimborso     : +${rimborso} crediti`);
      console.log(`SF crediti   : ${sf.crediti} → ${creditiDopo}`);
      console.log(`SF patrimonio: ${sf.patrimonio} → ${patrimonioDopo}`);
    } else {
      console.log(`⚠ SF mancante per ${c.fantaTeam.nome}: rimborso non applicabile`);
    }
  } else {
    console.log(`Rimborso     : nessuno (tipo ${c.tipo})`);
  }
  console.log('═══════════════════════════════════════');
  console.log('Nessuna modifica applicata (dry-run).');
  console.log('Per applicare: pagina /admin/svincoli-inattivi oppure ri-esegui con --apply');
}

main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
