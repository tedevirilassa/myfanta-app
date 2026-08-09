/**
 * Simula + verifica la conferma proposta asta per Samardzic (Danilo).
 * Rollback automatico: usa $transaction con throw finale.
 */
require('dotenv').config();
const prisma = require('../src/lib/prisma');

const GIOCATORE_NOME = 'Lazar Samardzic';
const PRESIDENTE_NICK = 'Danilo';
const DURATA = 2;
const CATEGORIA = 'InRosa';

(async () => {
  // 1. Trova giocatore e utente
  const giocatore = await prisma.giocatore.findFirst({
    where: { nome: { contains: 'Samardzic', mode: 'insensitive' } },
    select: { id: true, nome: true, ruolo: true, squadra: true, valore: true },
  });
  if (!giocatore) throw new Error('Giocatore non trovato');
  console.log('Giocatore:', giocatore);

  const user = await prisma.user.findFirst({
    where: { nickname: { contains: PRESIDENTE_NICK, mode: 'insensitive' } },
    include: { fantaTeam: { select: { id: true, nome: true } } },
  });
  if (!user) throw new Error('Utente non trovato');
  const fantaTeam = user.fantaTeam;
  console.log('Utente:', user.id, user.nickname, '→', fantaTeam?.nome, `(ftId=${fantaTeam?.id})`);

  // 2. Proposta PENDING
  const proposta = await prisma.propostaContrattoAsta.findFirst({
    where: { giocatoreId: giocatore.id, userId: user.id, status: 'PENDING' },
    orderBy: { createdAt: 'desc' },
  });
  if (!proposta) throw new Error('Nessuna proposta PENDING trovata per questo giocatore/utente');
  console.log('\nProposta trovata:', JSON.stringify({
    id: proposta.id,
    offerta: Number(proposta.offerta),
    stipendio: Number(proposta.stipendio),
    costoTotale: Number(proposta.costoTotale),
    dataStipula: proposta.dataStipula,
    scadenzaAt: proposta.scadenzaAt,
  }, null, 2));

  // 3. SF pre-operazione
  const sfPre = await prisma.situazioneFinanziaria.findFirst({ where: { fantaTeamId: fantaTeam.id } });
  console.log('\nSF PRE:', {
    crediti:    Number(sfPre.crediti),
    patrimonio: Number(sfPre.patrimonio),
    stipendi:   Number(sfPre.stipendi),
  });

  // 4. Rosa pre-operazione
  const rosaPre = await prisma.rosaGiocatore.findMany({
    where: { fantaTeamId: fantaTeam.id },
    include: { giocatore: { select: { nome: true, ruolo: true } } },
  });
  console.log(`\nRosa PRE: ${rosaPre.length} giocatori`);
  const samardzicInRosa = rosaPre.find(r => r.giocatoreId === giocatore.id);
  console.log('Samardzic in rosa PRE:', samardzicInRosa ?? 'assente');

  // ── SIMULAZIONE IN TRANSAZIONE CON ROLLBACK FINALE ──────────────────────────
  let esito;
  try {
    await prisma.$transaction(async (tx) => {
      // a. Invalida contratti precedenti
      await tx.contratto.updateMany({
        where: { giocatoreId: giocatore.id, valido: true },
        data:  { valido: false },
      });

      // b. Calcola dataFine (stringa MM-YYYY, come fa il controller reale)
      const [mm, yyyy] = proposta.dataStipula.split('-').map(Number);
      const meseInizio = 7; // default
      const fineAnno = mm >= meseInizio ? yyyy + DURATA : yyyy + DURATA - 1;
      const dataFine = String(meseInizio).padStart(2, '0') + '-' + fineAnno;

      // c. Crea contratto
      const contratto = await tx.contratto.create({
        data: {
          tipo:              'Acquisto',
          dataStipula:       proposta.dataStipula,
          durataContratto:   DURATA,
          dataFine,
          giocatoreId:       giocatore.id,
          fantaTeamId:       fantaTeam.id,
          valoreGiocatore:   giocatore.valore ? Number(giocatore.valore) : null,
          importoOperazione: Number(proposta.stipendio),
          prezzoAcquisto:    Number(proposta.offerta),
          provenienza:       'Asta',
          destinazione:      user.nickname,
          valido:            true,
        },
      });

      // d. Upsert rosa
      await tx.rosaGiocatore.upsert({
        where:  { fantaTeamId_giocatoreId: { fantaTeamId: fantaTeam.id, giocatoreId: giocatore.id } },
        update: { categoria: CATEGORIA },
        create: { fantaTeamId: fantaTeam.id, giocatoreId: giocatore.id, categoria: CATEGORIA, stagione: '2025-2026' },
      });

      // e. Aggiorna proposta
      await tx.propostaContrattoAsta.update({
        where: { id: proposta.id },
        data:  { status: 'ACCEPTED', durataContratto: DURATA, categoria: CATEGORIA, contrattoId: contratto.id },
      });

      // f. Leggi stato POST dentro la transazione
      const sfPost = await tx.situazioneFinanziaria.findFirst({ where: { fantaTeamId: fantaTeam.id } });
      const rosaPost = await tx.rosaGiocatore.findMany({ where: { fantaTeamId: fantaTeam.id } });
      const samardzicPost = rosaPost.find(r => r.giocatoreId === giocatore.id);
      const contrattoCheck = await tx.contratto.findUnique({ where: { id: contratto.id } });

      esito = {
        contratto: {
          id:              contratto.id,
          tipo:            contrattoCheck.tipo,
          durata:          contrattoCheck.durataContratto,
          dataFine:        contrattoCheck.dataFine,
          prezzoAcquisto:  Number(contrattoCheck.prezzoAcquisto),
          stipendio:       Number(contrattoCheck.importoOperazione),
          valido:          contrattoCheck.valido,
        },
        sfPost: {
          crediti:    Number(sfPost.crediti),
          patrimonio: Number(sfPost.patrimonio),
          stipendi:   Number(sfPost.stipendi),
        },
        rosaCount: rosaPost.length,
        samardzicInRosa: samardzicPost ? { categoria: samardzicPost.categoria, stagione: samardzicPost.stagione } : 'NON TROVATO',
      };

      // ── ROLLBACK: non vogliamo modifiche reali ─────────────────────────────
      throw new Error('__ROLLBACK__');
    });
  } catch (e) {
    if (e.message !== '__ROLLBACK__') throw e;
  }

  // 5. Verifica post (valori letti dentro la tx, poi annullati)
  console.log('\n══════════════════════════════════════════');
  console.log('SIMULAZIONE (ROLLBACK APPLICATO — nessuna modifica reale)');
  console.log('══════════════════════════════════════════');
  console.log('\nContratto che verrebbe creato:', esito.contratto);

  const sfPreNum  = { crediti: Number(sfPre.crediti), patrimonio: Number(sfPre.patrimonio), stipendi: Number(sfPre.stipendi) };
  const atteso    = {
    crediti:    +(sfPreNum.crediti    - Number(proposta.costoTotale)).toFixed(2),
    patrimonio: +(sfPreNum.patrimonio - Number(proposta.costoTotale)).toFixed(2),
    stipendi:   +(sfPreNum.stipendi   + Number(proposta.stipendio)).toFixed(2),
  };

  // NOTA: l'assegnazione asta scala GIÀ la SF al momento dell'assegnazione (applyAssegna).
  // Qui la SF NON viene scalata di nuovo — il contratto viene creato ma la SF non si tocca.
  console.log('\nSF PRE (già scalata da applyAssegna):', sfPreNum);
  console.log('SF POST attesa SE fossero ancora da scalare:', atteso, '← solo riferimento');
  console.log('SF POST reale (dentro tx):', esito.sfPost);

  const sfInvariata = JSON.stringify(sfPreNum) === JSON.stringify(esito.sfPost);
  console.log('SF invariata durante conferma (corretto — già scalata)?', sfInvariata ? '✅ SÌ' : '⚠️ NO (verifica)');

  console.log('\nRosa POST count:', esito.rosaCount, `(era ${rosaPre.length})`);
  console.log('Samardzic in rosa POST:', esito.samardzicInRosa);

  const rosaOk = esito.samardzicInRosa && esito.samardzicInRosa !== 'NON TROVATO' && esito.samardzicInRosa.categoria === CATEGORIA;
  console.log('Samardzic correttamente in rosa come InRosa?', rosaOk ? '✅ SÌ' : '❌ NO');

  // Conferma stato DB invariato dopo rollback
  const sfDopoRollback = await prisma.situazioneFinanziaria.findFirst({ where: { fantaTeamId: fantaTeam.id } });
  const propostaDopoRollback = await prisma.propostaContrattoAsta.findUnique({ where: { id: proposta.id } });
  console.log('\nDB dopo rollback:');
  console.log('  SF crediti:', Number(sfDopoRollback.crediti), sfPreNum.crediti === Number(sfDopoRollback.crediti) ? '✅' : '❌');
  console.log('  Proposta status:', propostaDopoRollback.status, propostaDopoRollback.status === 'PENDING' ? '✅' : '❌');

  await prisma.$disconnect();
})().catch(e => { console.error('ERRORE:', e.message); process.exit(1); });
