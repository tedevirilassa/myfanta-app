'use strict';
// Preview assegnazione asta 2026-06-24 con validazione budget
require('dotenv').config();
const { Pool } = require('pg');
const crypto   = require('crypto');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false });

// ── Stessa logica di computeAssignments ──────────────────────────────────────
function computeAssignments(nominations, offertePerGiocatore, sfCrediti, stipendioPct) {
  const offerIdx    = new Map();
  const assignments = new Map();
  const cascadeLog  = [];

  for (const nom of nominations) {
    const gId  = nom.giocatoreId;
    const pool = offertePerGiocatore.get(gId) || [];
    if (pool.length > 0) { assignments.set(gId, pool[0]); offerIdx.set(gId, 0); }
  }

  let changed = true, safety = 0;
  while (changed && safety++ < 200) {
    changed = false;
    const commitments = new Map();
    for (const [, offer] of assignments) {
      const ctot = Math.round(offer.importo * (1 + stipendioPct) * 100) / 100;
      commitments.set(offer.fantaTeamId, (commitments.get(offer.fantaTeamId) || 0) + ctot);
    }
    for (const [ftId, total] of commitments) {
      const crediti = sfCrediti.get(ftId) ?? Infinity;
      if (total > crediti + 0.005) {
        const myWins = [];
        for (const [gId, offer] of assignments)
          if (offer.fantaTeamId === ftId) myWins.push({ gId, offer });
        myWins.sort((a, b) => {
          const pA = a.offer.priorita ?? 9999, pB = b.offer.priorita ?? 9999;
          if (pA !== pB) return pB - pA;
          return a.offer.importo - b.offer.importo;
        });
        for (const { gId, offer } of myWins) {
          if ((commitments.get(ftId) || 0) <= crediti + 0.005) break;
          const ctot = Math.round(offer.importo * (1 + stipendioPct) * 100) / 100;
          commitments.set(ftId, Math.round(((commitments.get(ftId) || 0) - ctot) * 100) / 100);
          cascadeLog.push({ tipo: 'DROP', presidente: offer.presidenteNome, giocatore: offer.giocatoreNome,
            priorita: offer.priorita, offerta: offer.importo, totalePre: total, crediti });
          const p = offertePerGiocatore.get(gId) || [];
          const ni = (offerIdx.get(gId) ?? 0) + 1;
          if (ni < p.length) {
            offerIdx.set(gId, ni); assignments.set(gId, p[ni]);
            cascadeLog.push({ tipo: 'SUBENTRO', presidente: p[ni].presidenteNome, giocatore: offer.giocatoreNome, importo: p[ni].importo });
          } else {
            assignments.delete(gId); offerIdx.delete(gId);
            cascadeLog.push({ tipo: 'NO_WINNER', giocatore: offer.giocatoreNome });
          }
          changed = true; break;
        }
        if (changed) break;
      }
    }
  }
  return { assignments, cascadeLog };
}

async function main() {
  const client = await pool.connect();
  try {
    // Data asta dal DB (la più recente con offerte rivelate)
    const { rows: [lastRow] } = await client.query(`
      SELECT "auctionDate" FROM offerte_asta WHERE revealed=true ORDER BY "auctionDate" DESC LIMIT 1
    `);
    if (!lastRow) { console.log('Nessuna offerta rivelata trovata.'); return; }
    const auctionDate = lastRow.auctionDate;
    console.log('Asta:', auctionDate.toLocaleDateString('it-IT'));

    // Parametri
    const { rows: paramRows } = await client.query(`SELECT chiave, valore FROM parametri`);
    const params = {};
    paramRows.forEach(r => { params[r.chiave] = r.valore; });
    const mm = auctionDate.getMonth() + 1;
    const invI = parseInt((params.mercato_invernale_inizio || '01-01').split('-')[1], 10) || 1;
    const invF = parseInt((params.mercato_invernale_fine   || '15-02').split('-')[1], 10) || 2;
    const isInvernale = mm >= invI && mm <= invF;
    const stipendioPct = isInvernale
      ? parseFloat(params.stipendio_percentuale_invernale || '0.05')
      : parseFloat(params.stipendio_percentuale           || '0.10');
    console.log(`Stipendio pct: ${(stipendioPct * 100).toFixed(0)}%\n`);

    // Nomination
    const { rows: noms } = await client.query(`
      SELECT n.id, n."giocatoreId", g.nome AS "giocatoreNome", g.ruolo, g.valore,
             n."userId", fp.nickname, fp.email,
             ft.id AS "fantaTeamId", ft.nome AS "teamNome"
      FROM nominations n
      JOIN giocatori g ON g.id = n."giocatoreId"
      JOIN fantapresidenti fp ON fp.id = n."userId"
      LEFT JOIN fanta_teams ft ON ft."userId" = fp.id
      WHERE n."auctionDate" = $1 AND n.status != 'CANCELLED'
      ORDER BY n."createdAt"
    `, [auctionDate]);

    // Offerte rivelate
    const { rows: offerteRows } = await client.query(`
      SELECT o."giocatoreId", o."fantaTeamId", o.importo, o.priorita, o."createdAt",
             g.nome AS "giocatoreNome", g.ruolo,
             fp.nickname, fp.email,
             ft.nome AS "teamNome"
      FROM offerte_asta o
      JOIN giocatori g ON g.id = o."giocatoreId"
      JOIN fantapresidenti fp ON fp.id = o."userId"
      LEFT JOIN fanta_teams ft ON ft.id = o."fantaTeamId"
      WHERE o."auctionDate" = $1 AND o.revealed = true
    `, [auctionDate]);

    // Offerte virtuali (nominanti senza offerta → valore base)
    const allOfferte = [...offerteRows.map(o => ({ ...o, importo: parseFloat(o.importo) }))];
    const offerteKeys = new Set(offerteRows.map(o => `${o.giocatoreId}_${o.fantaTeamId}`));
    for (const nom of noms) {
      if (!nom.fantaTeamId) continue;
      const key = `${nom.giocatoreId}_${nom.fantaTeamId}`;
      if (!offerteKeys.has(key)) {
        allOfferte.push({
          giocatoreId: nom.giocatoreId, fantaTeamId: nom.fantaTeamId,
          importo: parseFloat(nom.valore || 0), priorita: null,
          createdAt: new Date(0), _isVirtual: true,
          giocatoreNome: nom.giocatoreNome, ruolo: nom.ruolo,
          nickname: nom.nickname, email: nom.email, teamNome: nom.teamNome,
        });
      }
    }

    // VMR tiebreaker
    const bidderFtIds = [...new Set(allOfferte.map(o => o.fantaTeamId).filter(Boolean))];
    const ROLE_MAX = { P: 3, D: 8, C: 8, A: 6 };
    const vmrMap = {};
    if (bidderFtIds.length > 0) {
      const { rows: squads } = await client.query(`
        SELECT c."fantaTeamId", g.ruolo,
               COALESCE((SELECT valore FROM quotazioni WHERE "giocatoreId"=g.id ORDER BY "createdAt" DESC LIMIT 1), 0) AS valore
        FROM contratti c JOIN giocatori g ON g.id = c."giocatoreId"
        WHERE c.valido=true AND c."fantaTeamId" = ANY($1)
      `, [bidderFtIds]);
      const totals = {};
      squads.forEach(r => {
        const k = `${r.fantaTeamId}_${r.ruolo}`;
        totals[k] = (totals[k] || 0) + parseFloat(r.valore || 0);
      });
      bidderFtIds.forEach(ftId => {
        vmrMap[ftId] = {};
        ['P','D','C','A'].forEach(r => { vmrMap[ftId][r] = (totals[`${ftId}_${r}`] || 0) / (ROLE_MAX[r] || 1); });
      });
    }
    const playerRoles = {};
    noms.forEach(n => { playerRoles[n.giocatoreId] = n.ruolo; });

    // Raggruppa e ordina
    const grouped = {};
    allOfferte.forEach(o => {
      if (!grouped[o.giocatoreId]) grouped[o.giocatoreId] = [];
      grouped[o.giocatoreId].push({
        ...o,
        _vmr: vmrMap[o.fantaTeamId]?.[playerRoles[o.giocatoreId]] ?? Infinity,
        presidenteNome: o.nickname || o.email || '?',
      });
    });
    Object.values(grouped).forEach(grp => {
      grp.sort((a, b) => {
        const dImp = b.importo - a.importo; if (dImp !== 0) return dImp;
        const dVmr = a._vmr - b._vmr;      if (Math.abs(dVmr) > 0.0001) return dVmr;
        return new Date(a.createdAt) - new Date(b.createdAt);
      });
    });
    const offertePerGiocatore = new Map(Object.entries(grouped).map(([k, v]) => [parseInt(k), v]));

    // SF crediti
    const { rows: sfRows } = await client.query(`
      SELECT id, "fantaTeamId", crediti, stipendi, "nomePresidente"
      FROM situazione_finanziaria
      WHERE "fantaTeamId" = ANY($1)
    `, [bidderFtIds]);
    const sfCrediti = new Map(sfRows.map(sf => [sf.fantaTeamId, parseFloat(sf.crediti)]));
    const sfMap     = new Map(sfRows.map(sf => [sf.fantaTeamId, sf]));

    // Stampa crediti disponibili
    console.log('── Crediti disponibili ───────────────────────────────────');
    sfRows.forEach(sf => {
      const pres = allOfferte.find(o => o.fantaTeamId === sf.fantaTeamId);
      console.log(`  ${(pres?.teamNome || sf.fantaTeamId).padEnd(25)} crediti=${parseFloat(sf.crediti).toFixed(2)}M`);
    });
    console.log('');

    // Algoritmo
    const { assignments, cascadeLog } = computeAssignments(noms, offertePerGiocatore, sfCrediti, stipendioPct);

    // Output assegnazioni
    console.log('── Assegnazioni proposte ──────────────────────────────────');
    for (const nom of noms) {
      const gId  = nom.giocatoreId;
      const asgn = assignments.get(gId);
      if (asgn) {
        const stip = Math.round(asgn.importo * stipendioPct * 100) / 100;
        const cTot = Math.round(asgn.importo * (1 + stipendioPct) * 100) / 100;
        const v    = asgn._isVirtual ? ' (offerta base)' : '';
        console.log(`  ✅ ${nom.giocatoreNome.padEnd(25)} → ${(asgn.presidenteNome + ' / ' + (asgn.teamNome || '')).padEnd(30)} offerta=${asgn.importo.toFixed(2)}M stip=${stip.toFixed(2)}M  TOTALE=${cTot.toFixed(2)}M${v}`);
      } else {
        console.log(`  ❌ ${nom.giocatoreNome.padEnd(25)} → non assegnato`);
      }
    }

    // Budget finale
    console.log('\n── Budget finale per presidente ───────────────────────────');
    const budgetFin = new Map();
    for (const [, asgn] of assignments) {
      const ftId = asgn.fantaTeamId;
      if (!budgetFin.has(ftId)) budgetFin.set(ftId, { nome: asgn.presidenteNome, team: asgn.teamNome, totale: 0, wins: [] });
      const cTot = Math.round(asgn.importo * (1 + stipendioPct) * 100) / 100;
      budgetFin.get(ftId).totale = Math.round((budgetFin.get(ftId).totale + cTot) * 100) / 100;
      budgetFin.get(ftId).wins.push(asgn.giocatoreNome);
    }
    for (const [ftId, b] of budgetFin) {
      const crediti = sfCrediti.get(ftId) ?? 0;
      const ok = b.totale <= crediti + 0.005;
      console.log(`  ${ok ? '✅' : '❌'} ${b.team.padEnd(25)} impegno=${b.totale.toFixed(2)}M / crediti=${crediti.toFixed(2)}M  [${b.wins.join(', ')}]`);
    }

    // Cascata
    if (cascadeLog.length > 0) {
      console.log('\n── Cascata budget ─────────────────────────────────────────');
      cascadeLog.forEach(ev => {
        if (ev.tipo === 'DROP')
          console.log(`  ⬇  ${ev.presidente} sforava (${ev.totalePre.toFixed(2)}M > ${ev.crediti.toFixed(2)}M) → rilascia ${ev.giocatore} (prio=${ev.priorita ?? '—'}, ${ev.offerta.toFixed(2)}M)`);
        else if (ev.tipo === 'SUBENTRO')
          console.log(`  ➡  Subentra ${ev.presidente} per ${ev.giocatore} a ${ev.importo.toFixed(2)}M`);
        else
          console.log(`  ⚪  ${ev.giocatore} senza vincitore`);
      });
    } else {
      console.log('\n✅ Nessuna cascata necessaria — tutti i budget rispettati.');
    }

  } finally {
    client.release();
    await pool.end();
  }
}

main().catch(e => { console.error('❌', e.message); process.exit(1); });
