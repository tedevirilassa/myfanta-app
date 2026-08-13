/**
 * fix-tutte-rose.js — risolve i disallineamenti trovati da check-tutte-rose.js
 * - MISSING_ROSA: crea rosa_giocatori mancanti + corregge violazioni di slot
 * - ORPHAN_ROSA:  elimina record rosa_giocatori senza contratto valido
 */
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

const ROLE_MAX    = { P: 3, D: 8, C: 8, A: 6 };
const STAGIONE    = '2026-2027';
const MAX_FR      = 5;

async function fixTeam(team) {
  const contratti = await prisma.contratto.findMany({
    where: { fantaTeamId: team.id, valido: true },
    select: { giocatoreId: true },
  });
  const rosa = await prisma.rosaGiocatore.findMany({
    where:   { fantaTeamId: team.id },
    include: { giocatore: { select: { ruolo: true, nome: true } } },
  });

  const validIds = new Set(contratti.map(c => c.giocatoreId));
  const rosaIds  = new Set(rosa.map(r => r.giocatoreId));

  const missing = contratti.filter(c => !rosaIds.has(c.giocatoreId)).map(c => c.giocatoreId);
  const orphans = rosa.filter(r => !validIds.has(r.giocatoreId));

  // 1. Elimina record orfani
  for (const r of orphans) {
    await prisma.rosaGiocatore.delete({
      where: { fantaTeamId_giocatoreId: { fantaTeamId: team.id, giocatoreId: r.giocatoreId } },
    });
    console.log(`  [ORPHAN] Rimosso ${r.giocatore.nome} (nessun contratto valido)`);
  }

  // 2. Crea record mancanti come InRosa
  for (const giocatoreId of missing) {
    await prisma.rosaGiocatore.upsert({
      where:  { fantaTeamId_giocatoreId: { fantaTeamId: team.id, giocatoreId } },
      create: { fantaTeamId: team.id, giocatoreId, categoria: 'InRosa', stagione: STAGIONE },
      update: {},
    });
    const g = await prisma.giocatore.findUnique({ where: { id: giocatoreId }, select: { nome: true, ruolo: true } });
    console.log(`  [MISSING] Creato InRosa: ${g?.ruolo} ${g?.nome}`);
  }

  // 3. Verifica e correggi violazioni di slot (solo se ci sono stati inserimenti)
  if (missing.length > 0) {
    const rosaAggiornata = await prisma.rosaGiocatore.findMany({
      where:   { fantaTeamId: team.id },
      include: { giocatore: { select: { ruolo: true, nome: true } } },
    });
    const inRosa = rosaAggiornata.filter(r => r.categoria === 'InRosa');
    let frCount  = rosaAggiornata.filter(r => r.categoria === 'FuoriRosa').length;

    for (const [ruolo, max] of Object.entries(ROLE_MAX)) {
      const pool = inRosa.filter(r => r.giocatore.ruolo === ruolo);
      if (pool.length <= max) continue;
      const eccesso    = pool.length - max;
      // Priorità: sposta prima quelli appena creati
      const candidati  = pool.filter(r => missing.includes(r.giocatoreId));
      const daSpotare  = candidati.slice(0, eccesso);
      console.log(`  [VIOLATION] ${ruolo}: ${pool.length}/${max} (+${eccesso})`);
      for (const r of daSpotare) {
        if (frCount >= MAX_FR) {
          console.log(`    ⚠️  FuoriRosa piena — intervento manuale per ${r.giocatore.nome}`);
          continue;
        }
        await prisma.rosaGiocatore.update({
          where: { fantaTeamId_giocatoreId: { fantaTeamId: team.id, giocatoreId: r.giocatoreId } },
          data:  { categoria: 'FuoriRosa' },
        });
        frCount++;
        console.log(`    ✅ ${r.giocatore.nome} → FuoriRosa`);
      }
    }
  }
}

async function main() {
  const teams = await prisma.fantaTeam.findMany({ orderBy: { nome: 'asc' } });

  for (const team of teams) {
    const contratti = await prisma.contratto.findMany({ where: { fantaTeamId: team.id, valido: true }, select: { giocatoreId: true } });
    const rosa      = await prisma.rosaGiocatore.findMany({ where: { fantaTeamId: team.id }, select: { giocatoreId: true } });
    const validIds  = new Set(contratti.map(c => c.giocatoreId));
    const rosaIds   = new Set(rosa.map(r => r.giocatoreId));
    const hasMissing = contratti.some(c => !rosaIds.has(c.giocatoreId));
    const hasOrphans = rosa.some(r => !validIds.has(r.giocatoreId));

    if (!hasMissing && !hasOrphans) { console.log(`[OK] ${team.nome}`); continue; }

    console.log(`\n[FIX] ${team.nome} (id:${team.id})`);
    await fixTeam(team);
  }
  console.log('\nFix completato su tutte le rose.');
}

main().catch(console.error).finally(() => prisma.$disconnect());
