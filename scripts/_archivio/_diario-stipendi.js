'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');

async function main() {
  const params = await (require('../src/services/parametri.service')).getAll();
  const meseInizio = parseInt((params.stagione_inizio || '01-07').split('-')[1] || '7', 10);
  const now = new Date();
  const annoInizio = now.getMonth() + 1 >= meseInizio ? now.getFullYear() : now.getFullYear() - 1;
  const annoFineStagione = annoInizio;

  // Contratti che Step 2B addebiterebbe
  const candidati = await prisma.contratto.findMany({
    where: { tipo: 'Acquisto', valido: true },
    include: {
      giocatore: { select: { nome: true, ruolo: true } },
      fantaTeam:  { include: { user: { select: { nickname: true, email: true } } } },
    },
    orderBy: [{ fantaTeam: { nome: 'asc' } }, { importoOperazione: 'desc' }],
  });

  const da_addebitare = [];
  for (const c of candidati) {
    if (!c.dataFine || !/^\d{2}-\d{4}$/.test(c.dataFine)) continue;
    const annoFine = parseInt(c.dataFine.split('-')[1], 10);
    if (annoFine <= annoFineStagione) continue;
    const isInvernale = typeof c.dataStipula === 'string'
      && c.dataStipula.startsWith('01-')
      && parseInt(c.dataStipula.split('-')[1], 10) === annoFineStagione;
    const stipendioAttuale  = Number(c.importoOperazione || 0);
    const stipendioAddebito = isInvernale
      ? Math.round(stipendioAttuale * 2 * 100) / 100
      : stipendioAttuale;
    da_addebitare.push({
      presidente: c.fantaTeam.user?.nickname || c.fantaTeam.user?.email || '?',
      team:       c.fantaTeam.nome,
      giocatore:  c.giocatore.nome,
      ruolo:      c.giocatore.ruolo,
      dataFine:   c.dataFine,
      dataStipula: c.dataStipula,
      stipendioAttuale,
      stipendioAddebito,
      isInvernale,
    });
  }

  const perTeam = {};
  for (const r of da_addebitare) {
    const k = r.team;
    if (!perTeam[k]) perTeam[k] = { presidente: r.presidente, team: r.team, totale: 0, giocatori: [] };
    perTeam[k].totale = Math.round((perTeam[k].totale + r.stipendioAddebito) * 100) / 100;
    perTeam[k].giocatori.push(r);
  }
  const totaleGlobale = Object.values(perTeam).reduce((s, t) => Math.round((s + t.totale) * 100) / 100, 0);

  console.log('══════════════════════════════════════════════════════════════════════════');
  console.log('  ANTEPRIMA STEP 2B — ADDEBITO STIPENDI PLURIENNALI');
  console.log(`  Stagione: ${annoInizio}-${annoInizio+1}  |  ${da_addebitare.length} contratti  |  TOTALE LEGA: ${totaleGlobale.toFixed(2)} M`);
  console.log('  (Step 2B va eseguito manualmente dall\'admin in /admin/fine-stagione)');
  console.log('══════════════════════════════════════════════════════════════════════════\n');

  for (const t of Object.values(perTeam).sort((a, b) => b.totale - a.totale)) {
    console.log(`── ${t.team} (pres. ${t.presidente}) ── ADDEBITO TOT: ${t.totale.toFixed(2)} M ──`);
    for (const g of t.giocatori) {
      const note = g.isInvernale ? ' ★RIALLINEAMENTO (×2)' : '';
      console.log(`   [${g.ruolo}] ${g.giocatore.padEnd(30)} ${g.stipendioAddebito.toFixed(2).padStart(6)} M  fine ${g.dataFine}${note}`);
    }
    console.log('');
  }

  // Diario storico
  const movimenti = await prisma.movimentoFinanziario.findMany({
    where: { causale: { in: ['PAGAMENTO_STIPENDIO_RINNOVO','PAGAMENTO_STIPENDIO_P2P','PAGAMENTO_STIPENDIO_PLURIENNALE','STORNO_STIPENDIO_P2P','STORNO_STIPENDIO_INATTIVO'] } },
    include: { fantaTeam: { include: { user: { select: { nickname: true } } } } },
    orderBy: { createdAt: 'asc' },
  });

  console.log('══════════════════════════════════════════════════════════════════════════');
  console.log(`  DIARIO STORICO STIPENDI PAGATI/STORNATI: ${movimenti.length} movimenti`);
  if (movimenti.length === 0) {
    console.log('  → Nessun pagamento ancora registrato. Step 2B non è mai stato eseguito.');
  } else {
    for (const m of movimenti) {
      let ctx = {}; try { ctx = JSON.parse(m.contesto || '{}'); } catch {}
      const segno = Number(m.importo) >= 0 ? '+' : '';
      console.log(`  ${m.createdAt.toISOString().slice(0,10)} | ${m.causale.padEnd(36)} | ${segno}${Number(m.importo).toFixed(2).padStart(7)} M | ${m.fantaTeam?.user?.nickname || '?'} | ${ctx.giocatoreNome || '?'}`);
    }
  }
  console.log('══════════════════════════════════════════════════════════════════════════');
}
main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
