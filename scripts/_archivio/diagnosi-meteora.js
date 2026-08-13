require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

async function main() {
  const team = await prisma.fantaTeam.findFirst({ where: { nome: { contains: 'Meteora', mode: 'insensitive' } } });
  if (!team) { console.log('Team non trovato'); return; }
  console.log('Team:', team.nome, 'id:', team.id);

  const rosa = await prisma.rosaGiocatore.findMany({
    where: { fantaTeamId: team.id },
    include: { giocatore: { select: { nome: true, ruolo: true, eta: true } } },
    orderBy: [{ categoria: 'asc' }, { giocatore: { ruolo: 'asc' } }],
  });

  const contratti = await prisma.contratto.findMany({
    where: { fantaTeamId: team.id, valido: true },
    select: { giocatoreId: true, tipo: true },
  });
  const validIds = new Set(contratti.map(c => c.giocatoreId));

  console.log('\n=== RosaGiocatore records ===');
  for (const r of rosa) {
    const ok = validIds.has(r.giocatoreId);
    console.log(`[${r.categoria}] ${r.giocatore.ruolo} | ${r.giocatore.nome} | età:${r.giocatore.eta} | contratto valido: ${ok}`);
  }

  const inRosa = rosa.filter(r => r.categoria === 'InRosa');
  console.log('\n=== Conteggi InRosa per ruolo ===');
  for (const ruolo of ['P','D','C','A']) {
    console.log(ruolo + ': ' + inRosa.filter(r => r.giocatore.ruolo === ruolo).length);
  }

  console.log('\nContratti validi totali:', contratti.length);
  const orphans = rosa.filter(r => !validIds.has(r.giocatoreId));
  console.log('RosaGiocatore ORFANI (senza contratto valido):', orphans.length);
  for (const r of orphans) {
    console.log('  ORPHAN:', r.giocatore.ruolo, r.giocatore.nome, r.categoria);
  }

  // Anche contratti validi senza rosaGiocatore
  const rosaIds = new Set(rosa.map(r => r.giocatoreId));
  const contrattiSenzaRosa = contratti.filter(c => !rosaIds.has(c.giocatoreId));
  console.log('Contratti validi senza RosaGiocatore:', contrattiSenzaRosa.length);
  for (const c of contrattiSenzaRosa) {
    const g = await prisma.giocatore.findUnique({ where: { id: c.giocatoreId }, select: { nome: true, ruolo: true } });
    console.log('  MISSING ROSA:', g?.ruolo, g?.nome);
  }

  // Crea i record mancanti, poi correggi le violazioni di ruolo
  const missingIds = contratti.filter(c => !rosaIds.has(c.giocatoreId)).map(c => c.giocatoreId);
  if (missingIds.length === 0) { console.log('Nessun record mancante.'); return; }

  const STAGIONE = '2026-2027';
  console.log(`\nCreazione di ${missingIds.length} record RosaGiocatore mancanti (stagione ${STAGIONE})…`);
  await prisma.$transaction(async (tx) => {
    for (const giocatoreId of missingIds) {
      await tx.rosaGiocatore.upsert({
        where:  { fantaTeamId_giocatoreId: { fantaTeamId: team.id, giocatoreId } },
        create: { fantaTeamId: team.id, giocatoreId, categoria: 'InRosa', stagione: STAGIONE },
        update: {},
      });
    }
  });
  console.log('Record creati.');

  // Rileva e correggi violazioni di ruolo (sposta in FuoriRosa se possibile)
  const ROLE_MAX = { P: 3, D: 8, C: 8, A: 6 };
  const rosaAggiornata = await prisma.rosaGiocatore.findMany({
    where:   { fantaTeamId: team.id },
    include: { giocatore: { select: { nome: true, ruolo: true } } },
  });
  const inRosaAggiornata = rosaAggiornata.filter(r => r.categoria === 'InRosa');
  let fuoriRosaCount = rosaAggiornata.filter(r => r.categoria === 'FuoriRosa').length;
  const maxFuoriRosa = 5;

  for (const [ruolo, max] of Object.entries(ROLE_MAX)) {
    const pool = inRosaAggiornata.filter(r => r.giocatore.ruolo === ruolo);
    if (pool.length <= max) continue;
    const eccesso = pool.length - max;
    console.log(`\nViolazione ${ruolo}: ${pool.length}/${max} (+${eccesso})`);
    // Sposta gli ultimi arrivati (quelli appena creati, senza entry precedente)
    const candidati = pool.filter(r => missingIds.includes(r.giocatoreId));
    const daSpotare = candidati.slice(0, eccesso);
    for (const r of daSpotare) {
      if (fuoriRosaCount >= maxFuoriRosa) {
        console.log(`  ⚠️  FuoriRosa piena (${fuoriRosaCount}/${maxFuoriRosa}) — intervento manuale richiesto per ${r.giocatore.nome}`);
        continue;
      }
      await prisma.rosaGiocatore.update({
        where: { fantaTeamId_giocatoreId: { fantaTeamId: team.id, giocatoreId: r.giocatoreId } },
        data:  { categoria: 'FuoriRosa' },
      });
      fuoriRosaCount++;
      console.log(`  ✅ ${r.giocatore.nome} → FuoriRosa`);
    }
  }
  console.log('\nFix completato.');
}
main().catch(console.error).finally(() => prisma.$disconnect());
