'use strict';
/**
 * Inattiva tutti i giocatori le cui squadre non sono presenti nel parametro
 * serie_a_teams (squadre Serie A configurate nei parametri admin).
 *
 * Uso: node scripts/_inattiva-squadre-non-serieA.js [--apply]
 */
require('dotenv').config();
const prisma = require('../src/lib/prisma');

const DRY_RUN = !process.argv.includes('--apply');

async function main() {
  const p = await prisma.parametro.findUnique({ where: { chiave: 'serie_a_teams' } });
  if (!p) { console.log('Parametro serie_a_teams non trovato'); return; }
  const serieA = JSON.parse(p.valore);
  console.log(`Serie A configurata (${serieA.length}): ${serieA.join(', ')}`);
  console.log(DRY_RUN ? '\n[DRY-RUN] Nessuna modifica applicata.\n' : '\n[APPLY] Modifica in corso…\n');

  // Giocatori attivi con squadra fuori dalla Serie A configurata
  const candidati = await prisma.giocatore.findMany({
    where: {
      active:  true,
      squadra: { notIn: serieA },
    },
    select: { id: true, nome: true, squadra: true, ruolo: true },
    orderBy: [{ squadra: 'asc' }, { nome: 'asc' }],
  });

  // Raggruppa per squadra
  const perSquadra = {};
  for (const g of candidati) {
    const sq = g.squadra || '(nessuna)';
    if (!perSquadra[sq]) perSquadra[sq] = [];
    perSquadra[sq].push(g);
  }

  for (const [sq, giocatori] of Object.entries(perSquadra)) {
    console.log(`${sq}: ${giocatori.length} giocatori → active: false`);
    if (!DRY_RUN) {
      await prisma.giocatore.updateMany({
        where: { id: { in: giocatori.map(g => g.id) } },
        data:  { active: false },
      });
    }
  }

  console.log(`\nTotale: ${candidati.length} giocatori${DRY_RUN ? ' da inattivare (dry-run)' : ' inattivati'}.`);
  if (DRY_RUN) console.log('Riesegui con --apply per applicare le modifiche.');
}

main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
