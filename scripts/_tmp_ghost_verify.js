// scripts/_tmp_ghost_verify.js — verifica la logica del controller showContrattiGhost
require('dotenv').config();
const prisma = require('../src/lib/prisma');

(async () => {
  const oggi = new Date();
  const candidati = await prisma.contratto.findMany({
    where: { valido: false, dataFine: { gt: oggi }, giocatore: { active: false } },
    include: {
      giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true } },
      fantaTeam: { select: { id: true, nome: true, user: { select: { nickname: true, email: true } } } },
    },
    orderBy: [{ dataFine: 'asc' }, { giocatore: { nome: 'asc' } }],
  });

  const tutte = await prisma.contratto.findMany({ select: { giocatoreId: true, fantaTeamId: true } });
  const teamsPerGiocatore = new Map();
  for (const c of tutte) {
    if (!teamsPerGiocatore.has(c.giocatoreId)) teamsPerGiocatore.set(c.giocatoreId, new Set());
    teamsPerGiocatore.get(c.giocatoreId).add(c.fantaTeamId);
  }
  const contratti = candidati.filter((c) => {
    const teams = teamsPerGiocatore.get(c.giocatore.id) || new Set();
    return ![...teams].some((tid) => tid !== c.fantaTeamId);
  });

  console.log('Candidati (valido=false, dataFine>oggi, inactive):', candidati.length);
  console.log('Dopo filtro "nessun altro presidente":', contratti.length);
  console.log('\nPrimi 8:');
  contratti.slice(0, 8).forEach((c) => {
    console.log([c.id, c.giocatore.nome, 'dataFine=' + c.dataFine, 'team=' + c.fantaTeam.nome, 'dest=' + c.destinazione].join(' | '));
  });

  // Raggruppamento per FantaTeam (una sezione per presidente) come nel controller
  const sezioni = [];
  const sezioniMap = new Map();
  for (const c of contratti) {
    let sez = sezioniMap.get(c.fantaTeam.id);
    if (!sez) { sez = { fantaTeam: c.fantaTeam, contratti: [], count: 0 }; sezioniMap.set(c.fantaTeam.id, sez); sezioni.push(sez); }
    sez.contratti.push(c);
    sez.count++;
  }
  sezioni.sort((a, b) => b.count - a.count || a.fantaTeam.nome.localeCompare(b.fantaTeam.nome));
  console.log('\n=== Sezioni per presidente ===');
  sezioni.forEach((s) => console.log(s.fantaTeam.nome.padEnd(24), '->', s.count, 'contratti'));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
