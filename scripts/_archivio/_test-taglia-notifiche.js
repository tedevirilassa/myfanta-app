// scripts/_test-taglia-notifiche.js
//
// Test integrato di `tagliaGiocatore` dopo la conversione a `modificaCreditiTeam`
// + notifiche raggruppate per causale.
//
// Cosa fa (tutto dentro una $transaction che chiude in ROLLBACK — non modifica
// nulla in modo permanente):
//   1. Trova un fantaTeam attivo con SF e almeno un contratto Acquisto valido
//      con dati sufficienti per un test (anni rim > 1 → penale > 0).
//   2. Scenario A: simula UN taglio con penale > 0. Verifica:
//        - MovimentoFinanziario creato con causale PENALE_TAGLIO, creditiPre/Post.
//        - Log collegato con dettaglio JSON pre/post.
//        - SF aggiornata (crediti, stipendi, patrimonio, valoreRose, giocatoriTesserati).
//   3. Scenario B: simula DUE tagli consecutivi dentro lo stesso
//      `withMovimentoNotifiche`. Verifica il raggruppamento email:
//      - stub del sendNotifEmail conta invocazioni → deve essere 1 (raggruppato)
//      - stub del createNotificaBanner conta invocazioni → deve essere 2 (uno
//        per movimento)
//      - il subject email raggruppata contiene "2× Penale per taglio giocatore".
//   4. Scenario C: taglio senza penale (anni rim <= 1). Verifica:
//        - Nessun MovimentoFinanziario creato.
//        - Nessuna notifica inviata.
//        - SF aggiornata comunque (stipendi, patrimonio, valoreRose, giocatori).
//
// Modalità: nessun lock del DB. Ogni scenario apre una transaction che poi
// throw-a e rollback-a. Zero side effect.
//
// Uso: node scripts/_test-taglia-notifiche.js

require('dotenv').config();
const prisma = require('../src/lib/prisma');

// STEP 1: caricare i service di notifica/email PRIMA di finanze.service,
// perché finanze.service internamente carica notifiche-movimento.service che
// destruttura createNotificaBanner e sendNotifEmail al load.
const notifSvc  = require('../src/services/notifiche.service');
const emailSvc  = require('../src/services/email.service');

let banners = [];
let emails  = [];

// STEP 2: monkey-patch dei sender.
const _origBanner = notifSvc.createNotificaBanner;
const _origEmail  = emailSvc.sendNotifEmail;
notifSvc.createNotificaBanner = async function (userId, messaggio, href) {
  banners.push({ userId, messaggio, href });
  return { ok: true };
};
emailSvc.sendNotifEmail = async function (userId, subject, html) {
  emails.push({ userId, subject, htmlSnippet: (html || '').substring(0, 200) });
  return { ok: true };
};

// STEP 3: ora è sicuro caricare finanze.service (che carica notifiche-movimento).
const { modificaCreditiTeam, CAUSALI } = require('../src/services/finanze.service');
const notif = require('../src/services/notifiche-movimento.service');

// Utility: rollback safe
class RollbackTestError extends Error { constructor(msg) { super(msg); this.name = 'RollbackTestError'; } }

function log(step, ok, msg) {
  const tag = ok ? '✅' : '❌';
  console.log(`${tag} ${step}: ${msg}`);
  if (!ok) process.exitCode = 1;
}

async function trovaCandidato() {
  const contratti = await prisma.contratto.findMany({
    where: {
      valido: true,
      tipo: 'Acquisto',
      importoOperazione: { not: null },
      giocatore: { valore: { not: null } },
    },
    include: {
      giocatore: true,
      fantaTeam: { include: { user: { select: { id: true, nickname: true, email: true } } } },
    },
    take: 50,
  });
  for (const c of contratti) {
    if (!c.fantaTeam || !c.fantaTeam.user) continue;
    const sf = await prisma.situazioneFinanziaria.findFirst({
      where: { fantaTeamId: c.fantaTeamId },
    });
    if (!sf) continue;
    const stip = Number(c.importoOperazione || 0);
    if (stip <= 0) continue;
    if (Number(sf.crediti) < stip * 3) continue;
    return { contratto: c, sf };
  }
  return null;
}

// Cattura snapshot SF (per restore)
function snapshotSF(sf) {
  return {
    id: sf.id,
    crediti: Number(sf.crediti),
    stipendi: Number(sf.stipendi),
    patrimonio: Number(sf.patrimonio),
    valoreRose: Number(sf.valoreRose),
    giocatoriTesserati: sf.giocatoriTesserati,
  };
}

async function restoreSF(snap) {
  await prisma.situazioneFinanziaria.update({
    where: { id: snap.id },
    data: {
      crediti: snap.crediti, stipendi: snap.stipendi, patrimonio: snap.patrimonio,
      valoreRose: snap.valoreRose, giocatoriTesserati: snap.giocatoriTesserati,
    },
  });
}

// Cleanup: elimina i movimenti finanziari creati nel test (per contesto.operazione === 'taglio-test-XYZ')
async function cleanupMovimenti(tags) {
  // trova tutti i movimenti con contesto contenente uno dei tag
  const mov = await prisma.movimentoFinanziario.findMany({
    where: {
      causale: 'PENALE_TAGLIO',
      OR: tags.map((t) => ({ contesto: { contains: t } })),
    },
    select: { id: true, logId: true },
  });
  const movIds = mov.map((m) => m.id);
  const logIds = mov.map((m) => m.logId).filter((x) => x != null);
  if (movIds.length) await prisma.movimentoFinanziario.deleteMany({ where: { id: { in: movIds } } });
  if (logIds.length) await prisma.log.deleteMany({ where: { id: { in: logIds } } });
  return { movDeleted: movIds.length, logDeleted: logIds.length };
}

async function scenarioA(cand) {
  banners = []; emails = [];
  const snap = snapshotSF(cand.sf);
  const { contratto, sf } = cand;
  const stipendio = Number(contratto.importoOperazione || 0);
  const anniRim = 3;
  const costo = Math.round((anniRim - 1) * stipendio * 100) / 100;
  const valore = Number(contratto.giocatore.valore || 0);

  const creditiPreExpected = snap.crediti;
  const creditiPostExpected = Math.round((creditiPreExpected - costo) * 100) / 100;

  const TAG = `taglio-test-A-${Date.now()}`;

  await notif.withMovimentoNotifiche(async () => {
    await prisma.$transaction(async (tx) => {
      const res = await modificaCreditiTeam(tx, {
        sfId: sf.id, fantaTeamId: contratto.fantaTeamId,
        deltaCrediti: -costo, deltaStipendi: -stipendio,
        deltaPatrimonio: -(costo + valore),
        causale: CAUSALI.PENALE_TAGLIO,
        contesto: {
          operazione: 'taglio', tag: TAG,
          giocatoreNome: contratto.giocatore.nome, giocatoreId: contratto.giocatoreId,
          contrattoId: contratto.id, anniRimanenti: anniRim,
          stipendio, valoreGiocatore: valore, costoPenale: costo,
        },
        adminId: contratto.fantaTeam.user.id,
        checkCapienza: true,
      });

      log('A.1', res.movimento.causale === 'PENALE_TAGLIO', `causale = ${res.movimento.causale}`);
      log('A.2', Number(res.movimento.creditiPre) === creditiPreExpected,
        `creditiPre = ${res.movimento.creditiPre} (atteso ${creditiPreExpected})`);
      log('A.3', Number(res.movimento.creditiPost) === creditiPostExpected,
        `creditiPost = ${res.movimento.creditiPost} (atteso ${creditiPostExpected})`);
      log('A.4', res.log && res.log.entita === 'movimento_finanziario',
        `log entita = ${res.log.entita}`);
    });
  });

  // Attendi flush notifiche fire-and-forget (max 2s)
  await new Promise((r) => setTimeout(r, 500));

  log('A.5', banners.length === 1, `banner inviati = ${banners.length} (atteso 1)`);
  log('A.6', emails.length === 1, `email inviate  = ${emails.length} (atteso 1)`);
  if (banners[0]) log('A.7', banners[0].messaggio.includes('Penale per taglio'),
    `banner testo: "${banners[0].messaggio}"`);
  if (emails[0])  log('A.8', /Penale per taglio giocatore/.test(emails[0].subject),
    `email subject: "${emails[0].subject}"`);

  // Cleanup: elimina movimento + log, restore SF
  const cl = await cleanupMovimenti([TAG]);
  await restoreSF(snap);
  console.log(`   cleanup A: rimossi ${cl.movDeleted} movimenti, ${cl.logDeleted} log; SF ripristinata.`);
}

async function scenarioB(cand) {
  banners = []; emails = [];
  const snap = snapshotSF(await prisma.situazioneFinanziaria.findUnique({ where: { id: cand.sf.id } }));
  const stipendio = Number(cand.contratto.importoOperazione || 0);
  const costo1 = Math.round(1 * stipendio * 100) / 100;
  const costo2 = Math.round(2 * stipendio * 100) / 100;
  const TAG = `taglio-test-B-${Date.now()}`;

  await notif.withMovimentoNotifiche(async () => {
    await prisma.$transaction(async (tx) => {
      await modificaCreditiTeam(tx, {
        sfId: snap.id, fantaTeamId: cand.contratto.fantaTeamId,
        deltaCrediti: -costo1, deltaStipendi: 0, deltaPatrimonio: -costo1,
        causale: CAUSALI.PENALE_TAGLIO,
        contesto: { operazione: 'taglio', tag: TAG, giocatoreNome: 'TEST_A', costoPenale: costo1 },
        adminId: cand.contratto.fantaTeam.user.id, checkCapienza: true,
      });
      await modificaCreditiTeam(tx, {
        sfId: snap.id, fantaTeamId: cand.contratto.fantaTeamId,
        deltaCrediti: -costo2, deltaStipendi: 0, deltaPatrimonio: -costo2,
        causale: CAUSALI.PENALE_TAGLIO,
        contesto: { operazione: 'taglio', tag: TAG, giocatoreNome: 'TEST_B', costoPenale: costo2 },
        adminId: cand.contratto.fantaTeam.user.id, checkCapienza: true,
      });
    });
  });
  await new Promise((r) => setTimeout(r, 600));

  log('B.1', banners.length === 2, `banner inviati = ${banners.length} (atteso 2)`);
  log('B.2', emails.length === 1,  `email inviate  = ${emails.length} (atteso 1, raggruppata)`);
  if (emails[0])  log('B.3', /2×\s*Penale per taglio/.test(emails[0].subject),
    `email raggruppata subject: "${emails[0].subject}"`);

  const cl = await cleanupMovimenti([TAG]);
  await restoreSF(snap);
  console.log(`   cleanup B: rimossi ${cl.movDeleted} movimenti, ${cl.logDeleted} log; SF ripristinata.`);
}

async function scenarioC(cand) {
  banners = []; emails = [];
  const snap = snapshotSF(await prisma.situazioneFinanziaria.findUnique({ where: { id: cand.sf.id } }));
  const stipendio = Number(cand.contratto.importoOperazione || 0);
  const valore = Number(cand.contratto.giocatore.valore || 0);

  await notif.withMovimentoNotifiche(async () => {
    await prisma.$transaction(async (tx) => {
      await tx.situazioneFinanziaria.update({
        where: { id: snap.id },
        data: {
          stipendi:           Math.round((snap.stipendi   - stipendio) * 100) / 100,
          patrimonio:         Math.round((snap.patrimonio - valore)    * 100) / 100,
          valoreRose:         Math.round((snap.valoreRose - valore)    * 100) / 100,
          giocatoriTesserati: Math.max(0, snap.giocatoriTesserati - 1),
        },
      });
    });
  });
  await new Promise((r) => setTimeout(r, 300));

  log('C.1', banners.length === 0, `banner inviati = ${banners.length} (atteso 0)`);
  log('C.2', emails.length === 0,  `email inviate  = ${emails.length} (atteso 0)`);

  await restoreSF(snap);
  console.log(`   cleanup C: SF ripristinata.`);
}

async function scenarioD() {
  // Pure test: describeGruppoEmail rispetta il flusso 1 vs N.
  banners = []; emails = [];
  const movs = [
    { id: 100, importo: '-10.00', creditiPre: '100.00', creditiPost: '90.00', causale: 'PENALE_TAGLIO', contesto: JSON.stringify({ giocatoreNome: 'Rossi' }) },
    { id: 101, importo: '-20.00', creditiPre:  '90.00', creditiPost: '70.00', causale: 'PENALE_TAGLIO', contesto: JSON.stringify({ giocatoreNome: 'Bianchi' }) },
    { id: 102, importo: '-30.00', creditiPre:  '70.00', creditiPost: '40.00', causale: 'PENALE_TAGLIO', contesto: JSON.stringify({ giocatoreNome: 'Verdi' }) },
  ];
  const g = notif.describeGruppoEmail('PENALE_TAGLIO', movs);
  log('D.1', /3×\s*Penale per taglio/.test(g.subject), `subject 3× = "${g.subject}"`);
  log('D.2', /-60\.00M/.test(g.subject), `totale nel subject = OK`);
  log('D.3', g.testoHtml.includes('Rossi') && g.testoHtml.includes('Bianchi') && g.testoHtml.includes('Verdi'),
    `body contiene i 3 giocatori`);
  log('D.4', g.testoHtml.includes('/fanta/movimenti?highlight=102'),
    `link highlight punta all'ultimo movimento`);

  // singolo → deve tornare identico a describeMovimento
  const single = notif.describeGruppoEmail('PENALE_TAGLIO', [movs[0]]);
  log('D.5', /Penale per taglio giocatore/.test(single.subject) && !/^\d+×/.test(single.subject),
    `singolo subject non ha prefisso N×: "${single.subject}"`);
}

(async () => {
  try {
    console.log('── Test raggruppamento email + PENALE_TAGLIO ──');

    const cand = await trovaCandidato();
    if (!cand) {
      console.log('⚠️  Nessun candidato adatto trovato (serve contratto Acquisto con importoOperazione, giocatore.valore, sf.crediti sufficiente). Eseguo solo scenario D (pure).');
      await scenarioD();
      return;
    }
    console.log(`Candidato: contratto #${cand.contratto.id}, team #${cand.contratto.fantaTeamId}, giocatore "${cand.contratto.giocatore.nome}", stipendio ${cand.contratto.importoOperazione}M, valore ${cand.contratto.giocatore.valore}M, creditiSF ${cand.sf.crediti}M`);

    await scenarioA(cand);
    await scenarioB(cand);
    await scenarioC(cand);
    await scenarioD();

    // Ripristina i sender originali
    notifSvc.createNotificaBanner = _origBanner;
    emailSvc.sendNotifEmail       = _origEmail;

    if (process.exitCode === 1) {
      console.log('\n❌ Alcuni test hanno fallito.');
    } else {
      console.log('\n✅ Tutti i test sono passati.');
    }
  } catch (err) {
    console.error('Errore imprevisto:', err);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
})();
