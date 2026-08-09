/**
 * Corregge l'acquisto asta di Muharemovic per Marco (Como Supersonics):
 * stipendio vecchio: 2.76 M (27.6 × 10%)
 * stipendio corretto: 2.50 M (25 × 10%)
 * delta: -0.26 M su stipendi, +0.26 M su crediti/patrimonio
 *
 * Aggiorna: contratto, propostaContrattoAsta, movimentoFinanziario, SF
 */
require('dotenv').config();
const prisma = require('../src/lib/prisma');

const GIOCATORE_NOME = 'Tarik Muharemovic';
const TEAM_NOME = 'Como Supersonics';

const OFFERTA         = 27.60;
const STIPENDIO_CORR  = 2.50;   // 25 × 10%
const CTOT_CORR       = Math.round((OFFERTA + STIPENDIO_CORR) * 100) / 100; // 30.10
const STIPENDIO_VECH  = 2.76;
const CTOT_VECH       = 30.36;
const DELTA_STIP      = Math.round((STIPENDIO_VECH - STIPENDIO_CORR) * 100) / 100; // 0.26

(async () => {
  // --- Trova riferimenti
  const g = await prisma.giocatore.findFirst({ where: { nome: { contains: 'Muharemovic', mode: 'insensitive' } }, select: { id: true, nome: true, valore: true } });
  const ft = await prisma.fantaTeam.findFirst({ where: { nome: { contains: 'Como Supersonics', mode: 'insensitive' } }, select: { id: true, nome: true } });
  console.log('Giocatore:', g);
  console.log('FantaTeam:', ft);

  const contratto = await prisma.contratto.findFirst({
    where: { giocatoreId: g.id, fantaTeamId: ft.id, tipo: 'Acquisto', valido: true },
    orderBy: { id: 'desc' },
  });
  console.log('Contratto:', { id: contratto?.id, importoOp: Number(contratto?.importoOperazione), prezzoAcq: Number(contratto?.prezzoAcquisto) });

  const proposta = await prisma.propostaContrattoAsta.findFirst({
    where: { giocatoreId: g.id, fantaTeamId: ft.id },
    orderBy: { id: 'desc' },
  });
  console.log('Proposta:', { id: proposta?.id, stipendio: Number(proposta?.stipendio), costoTotale: Number(proposta?.costoTotale), status: proposta?.status });

  const movfin = await prisma.movimentoFinanziario.findFirst({
    where:   { fantaTeamId: ft.id, causale: 'ACQUISTO_ASTA' },
    include: { log: true },
    orderBy: { id: 'desc' },
  });
  const logDettaglio = movfin?.log ? JSON.parse(movfin.log.dettaglio) : null;
  console.log('MovFin:', { id: movfin?.id, importo: Number(movfin?.importo), contesto: movfin?.contesto });
  console.log('Log dettaglio:', logDettaglio ? { deltaCrediti: logDettaglio.deltaCrediti, deltaStipendi: logDettaglio.deltaStipendi } : 'n/a');

  const sf = await prisma.situazioneFinanziaria.findFirst({ where: { fantaTeamId: ft.id } });
  console.log('SF PRE:', { crediti: Number(sf.crediti), patrimonio: Number(sf.patrimonio), stipendi: Number(sf.stipendi) });

  console.log(`\nCorrezione: stipendio ${STIPENDIO_VECH} → ${STIPENDIO_CORR}, cTot ${CTOT_VECH} → ${CTOT_CORR}, delta +${DELTA_STIP} M su crediti/patrimonio, -${DELTA_STIP} M su stipendi`);

  await prisma.$transaction(async (tx) => {
    // 1. Contratto
    if (contratto) {
      await tx.contratto.update({
        where: { id: contratto.id },
        data:  { importoOperazione: STIPENDIO_CORR },
      });
      console.log('✅ Contratto aggiornato');
    }

    // 2. Proposta
    if (proposta) {
      await tx.propostaContrattoAsta.update({
        where: { id: proposta.id },
        data:  { stipendio: STIPENDIO_CORR, costoTotale: CTOT_CORR },
      });
      console.log('✅ Proposta aggiornata');
    }

    // 3. MovimentoFinanziario + Log dettaglio
    if (movfin) {
      const nuovoImporto    = Math.round((Number(movfin.importo) + DELTA_STIP) * 100) / 100; // -30.36 → -30.10
      const nuovoCreditiPost = Math.round((Number(movfin.creditiPost) + DELTA_STIP) * 100) / 100;
      await tx.movimentoFinanziario.update({
        where: { id: movfin.id },
        data:  { importo: nuovoImporto, creditiPost: nuovoCreditiPost },
      });
      console.log('✅ MovimentoFinanziario aggiornato:', { importo: nuovoImporto, creditiPost: nuovoCreditiPost });

      // Aggiorna anche il Log.dettaglio (deltaCrediti, deltaStipendi, post)
      if (movfin.log && logDettaglio) {
        logDettaglio.deltaCrediti  = Math.round((logDettaglio.deltaCrediti  + DELTA_STIP) * 100) / 100;
        logDettaglio.deltaStipendi = Math.round((logDettaglio.deltaStipendi - DELTA_STIP) * 100) / 100;
        if (logDettaglio.post) {
          logDettaglio.post.crediti    = Math.round((logDettaglio.post.crediti    + DELTA_STIP) * 100) / 100;
          logDettaglio.post.patrimonio = Math.round((logDettaglio.post.patrimonio + DELTA_STIP) * 100) / 100;
          logDettaglio.post.stipendi   = Math.round((logDettaglio.post.stipendi   - DELTA_STIP) * 100) / 100;
        }
        if (logDettaglio.contesto) {
          if (logDettaglio.contesto.stipendio  !== undefined) logDettaglio.contesto.stipendio  = STIPENDIO_CORR;
          if (logDettaglio.contesto.costoTotale !== undefined) logDettaglio.contesto.costoTotale = CTOT_CORR;
        }
        await tx.log.update({
          where: { id: movfin.log.id },
          data:  { dettaglio: JSON.stringify(logDettaglio) },
        });
        console.log('✅ Log dettaglio aggiornato:', { deltaCrediti: logDettaglio.deltaCrediti, deltaStipendi: logDettaglio.deltaStipendi });
      }
    }

    // 4. SF
    const nuoviCrediti    = Math.round((Number(sf.crediti)    + DELTA_STIP) * 100) / 100;
    const nuovoPatrimonio = Math.round((Number(sf.patrimonio) + DELTA_STIP) * 100) / 100;
    const nuoviStipendi   = Math.round((Number(sf.stipendi)   - DELTA_STIP) * 100) / 100;
    await tx.situazioneFinanziaria.update({
      where: { id: sf.id },
      data:  { crediti: nuoviCrediti, patrimonio: nuovoPatrimonio, stipendi: nuoviStipendi },
    });
    console.log('✅ SF aggiornata:', { crediti: nuoviCrediti, patrimonio: nuovoPatrimonio, stipendi: nuoviStipendi });
  });

  // Verifica finale
  const sfPost = await prisma.situazioneFinanziaria.findFirst({ where: { fantaTeamId: ft.id } });
  console.log('\nSF POST:', { crediti: Number(sfPost.crediti), patrimonio: Number(sfPost.patrimonio), stipendi: Number(sfPost.stipendi) });

  await prisma.$disconnect();
})().catch(e => { console.error('ERRORE:', e.message); process.exit(1); });
