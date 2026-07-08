/**
 * Riaccredita la differenza di stipendio asta a tutti i presidenti
 * che hanno pagato in eccesso (stipendio calcolato su offerta invece di valore TM).
 *
 * Logica: per ogni propostaContrattoAsta ACCEPTED o PENDING,
 *   stipendioCorretto = giocatore.valore × stipendioPct(auctionDate)
 *   delta = proposta.stipendio (addebitato) - stipendioCorretto
 *   se delta > 0.005 → riaccredita delta su SF, aggiorna contratto, proposta, movfin, log
 *
 * Idempotente: salta record già corretti (delta ≤ 0.005).
 */
require('dotenv').config();
const prisma = require('../src/lib/prisma');

// ── Riproduce getStipendioParam dal controller ────────────────────────────────
function getStipendioParam(auctionDate, params) {
  const mm = new Date(auctionDate).getMonth() + 1;
  const invI = parseInt((params.mercato_invernale_inizio || '01-01').split('-')[1], 10) || 1;
  const invF = parseInt((params.mercato_invernale_fine   || '15-02').split('-')[1], 10) || 2;
  const isInvernale = mm >= invI && mm <= invF;
  return isInvernale
    ? parseFloat(params.stipendio_percentuale_invernale || '0.05')
    : parseFloat(params.stipendio_percentuale           || '0.10');
}

(async () => {
  const params = await prisma.parametro.findMany().then(rows => {
    const m = {}; rows.forEach(r => { m[r.chiave] = r.valore; }); return m;
  });

  // Tutte le proposte applicate (ACCEPTED o PENDING), con giocatore e team
  const proposte = await prisma.propostaContrattoAsta.findMany({
    where:   { status: { in: ['ACCEPTED', 'PENDING'] } },
    include: {
      giocatore: { select: { id: true, nome: true, valore: true } },
      fantaTeam: { select: { id: true, nome: true } },
      user:      { select: { nickname: true } },
    },
    orderBy: { auctionDate: 'asc' },
  });

  console.log(`Proposte da verificare: ${proposte.length}`);

  const correzioni = [];

  for (const p of proposte) {
    const stipendioPct    = getStipendioParam(p.auctionDate, params);
    const valTM           = p.giocatore.valore ? Number(p.giocatore.valore) : 0;
    const offerta         = Number(p.offerta);
    const stipendioAddebitato = Number(p.stipendio);
    const stipendioCorretto   = Math.round(valTM * stipendioPct * 100) / 100;
    const cTotCorretto        = Math.round((offerta + stipendioCorretto) * 100) / 100;
    const delta               = Math.round((stipendioAddebitato - stipendioCorretto) * 100) / 100;

    if (delta <= 0.005) {
      console.log(`  ✅ OK  ${p.giocatore.nome} (${p.fantaTeam.nome}): stip ${stipendioAddebitato} == corretto ${stipendioCorretto}`);
      continue;
    }

    console.log(`  ⚠️  FIX ${p.giocatore.nome} (${p.fantaTeam.nome}): stip ${stipendioAddebitato} → ${stipendioCorretto} (delta +${delta} M da riaccreditare)`);
    correzioni.push({ p, stipendioCorretto, cTotCorretto, delta, stipendioPct });
  }

  if (correzioni.length === 0) {
    console.log('\nNessuna correzione necessaria.');
    await prisma.$disconnect();
    return;
  }

  console.log(`\nAvvio correzioni per ${correzioni.length} proposte...\n`);

  for (const { p, stipendioCorretto, cTotCorretto, delta } of correzioni) {
    const ftId = p.fantaTeamId;

    // Trova il contratto collegato
    const contratto = p.contrattoId
      ? await prisma.contratto.findUnique({ where: { id: p.contrattoId } })
      : await prisma.contratto.findFirst({
          where: { giocatoreId: p.giocatoreId, fantaTeamId: ftId, tipo: 'Acquisto', valido: true },
          orderBy: { id: 'desc' },
        });

    // Trova il movimentoFinanziario ACQUISTO_ASTA per questo team+giocatore
    const movfin = await prisma.movimentoFinanziario.findFirst({
      where:   { fantaTeamId: ftId, causale: 'ACQUISTO_ASTA' },
      include: { log: true },
      orderBy: { id: 'desc' },
    });

    // Trova SF
    const sf = await prisma.situazioneFinanziaria.findFirst({ where: { fantaTeamId: ftId } });

    await prisma.$transaction(async (tx) => {
      // 1. Contratto: correggi importoOperazione (stipendio)
      if (contratto) {
        await tx.contratto.update({
          where: { id: contratto.id },
          data:  { importoOperazione: stipendioCorretto },
        });
      }

      // 2. Proposta: correggi stipendio e costoTotale
      await tx.propostaContrattoAsta.update({
        where: { id: p.id },
        data:  { stipendio: stipendioCorretto, costoTotale: cTotCorretto },
      });

      // 3. MovimentoFinanziario: correggi importo e creditiPost
      if (movfin) {
        const nuovoImporto     = Math.round((Number(movfin.importo)     + delta) * 100) / 100;
        const nuovoCreditiPost = Math.round((Number(movfin.creditiPost) + delta) * 100) / 100;
        await tx.movimentoFinanziario.update({
          where: { id: movfin.id },
          data:  { importo: nuovoImporto, creditiPost: nuovoCreditiPost },
        });

        // Correggi anche il Log.dettaglio
        if (movfin.log) {
          try {
            const det = JSON.parse(movfin.log.dettaglio);
            if (det.deltaCrediti  !== undefined) det.deltaCrediti  = Math.round((det.deltaCrediti  + delta) * 100) / 100;
            if (det.deltaStipendi !== undefined) det.deltaStipendi = Math.round((det.deltaStipendi - delta) * 100) / 100;
            if (det.post) {
              if (det.post.crediti    !== undefined) det.post.crediti    = Math.round((det.post.crediti    + delta) * 100) / 100;
              if (det.post.patrimonio !== undefined) det.post.patrimonio = Math.round((det.post.patrimonio + delta) * 100) / 100;
              if (det.post.stipendi   !== undefined) det.post.stipendi   = Math.round((det.post.stipendi   - delta) * 100) / 100;
            }
            if (det.contesto) {
              if (det.contesto.stipendio   !== undefined) det.contesto.stipendio   = stipendioCorretto;
              if (det.contesto.costoTotale !== undefined) det.contesto.costoTotale = cTotCorretto;
            }
            await tx.log.update({ where: { id: movfin.log.id }, data: { dettaglio: JSON.stringify(det) } });
          } catch { /* log dettaglio non parsabile, skip */ }
        }
      }

      // 4. SF: riaccredita delta (crediti e patrimonio +delta, stipendi -delta)
      await tx.situazioneFinanziaria.update({
        where: { id: sf.id },
        data: {
          crediti:    Math.round((Number(sf.crediti)    + delta) * 100) / 100,
          patrimonio: Math.round((Number(sf.patrimonio) + delta) * 100) / 100,
          stipendi:   Math.round((Number(sf.stipendi)   - delta) * 100) / 100,
        },
      });

      // 5. Log di audit
      await tx.log.create({
        data: {
          azione:    'UPDATE',
          entita:    'proposta_contratto_asta',
          entitaId:  p.id,
          dettaglio: JSON.stringify({
            tipo:             'fix-stipendio-asta',
            giocatoreId:      p.giocatoreId,
            giocatoreNome:    p.giocatore.nome,
            fantaTeamId:      ftId,
            stipendioVecchio: Number(p.stipendio),
            stipendioCorretto,
            delta,
            riaccreditato: delta,
          }),
          adminId: 1,
        },
      });
    });

    // Aggiorna sf in memoria per log finale
    const sfPost = await prisma.situazioneFinanziaria.findFirst({ where: { fantaTeamId: ftId } });
    console.log(`  ✅ ${p.giocatore.nome} (${p.fantaTeam.nome}): +${delta} M riaccreditati → crediti ora ${Number(sfPost.crediti)}`);
  }

  console.log('\n✅ Tutte le correzioni applicate.');
  await prisma.$disconnect();
})().catch(e => { console.error('ERRORE:', e.message, e.stack); process.exit(1); });
