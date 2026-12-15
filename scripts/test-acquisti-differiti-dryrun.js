/**
 * scripts/_tmp_test_svincoli_deferiti.js
 *
 * TEST A SECCO (nessuna modifica permanente al DB) della nuova funzionalità
 * "svincolo dei giocatori inattivi alla decorrenza di un acquisto a mercato
 * chiuso" + spostamenti interni in U21.
 *
 * Tecnica: ogni scenario gira dentro una transazione che viene SEMPRE annullata
 * (ROLLBACK). Alla fine si confronta lo stato del DB prima/dopo per dimostrare
 * che nulla è cambiato (fa fede il test, non il log).
 */
'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const prisma           = require('../src/lib/prisma');
const parametriService = require('../src/services/parametri.service');
const sessioni         = require('../src/services/mercato-sessioni.service');
const mosseSvc         = require('../src/services/proposta-mosse.service');
const svincoloSvc      = require('../src/services/svincolo-inattivo.service');
const { _attiva }      = require('../src/services/acquisti-differiti.service');

const TEAM = 3;              // BOrdello e PEcorina
const OGGI = new Date('2027-01-02T12:00:00Z'); // dopo la decorrenza del 01/01/2027
const r2 = (n) => Math.round(Number(n) * 100) / 100;

async function snapshot(db) {
  const sf = await db.situazioneFinanziaria.findFirst({ where: { fantaTeamId: TEAM } });
  const rosa = await db.rosaGiocatore.groupBy({ by: ['categoria'], where: { fantaTeamId: TEAM }, _count: { _all: true } });
  const byCat = Object.fromEntries(rosa.map((r) => [r.categoria, r._count._all]));
  return {
    crediti:         Number(sf.crediti),
    stipendi:        Number(sf.stipendi),
    patrimonio:      Number(sf.patrimonio),
    valoreRose:      Number(sf.valoreRose),
    giocatoriTesserati: sf.giocatoriTesserati,
    inRosa:          byCat.InRosa || 0,
    fuoriRosa:       byCat.FuoriRosa || 0,
    u21:             byCat.U21 || 0,
    contrattiValidi: await db.contratto.count({ where: { fantaTeamId: TEAM, valido: true } }),
    mosseTabella:    await db.propostaMossaRosa.count(),
  };
}

function diff(a, b) {
  const out = [];
  for (const k of Object.keys(a)) {
    if (a[k] !== b[k]) out.push(`${k}: ${a[k]} → ${b[k]}`);
  }
  return out;
}

async function caricaProposta(id) {
  return prisma.propostaContrattoAsta.findUnique({
    where: { id },
    include: {
      giocatore: { select: { id: true, nome: true, ruolo: true, valore: true, eta: true, active: true } },
      fantaTeam: { include: { user: { select: { id: true, nickname: true, email: true } } } },
    },
  });
}

async function contestoRosa() {
  const [rosa, contratti] = await Promise.all([
    prisma.rosaGiocatore.findMany({
      where: { fantaTeamId: TEAM },
      include: { giocatore: { select: { nome: true, ruolo: true, eta: true, active: true } } },
    }),
    prisma.contratto.findMany({
      where: { fantaTeamId: TEAM, valido: true },
      select: {
        id: true, giocatoreId: true, tipo: true, valido: true, dataFine: true,
        durataContratto: true, importoOperazione: true,
        giocatore: { select: { nome: true, active: true, valore: true } },
      },
    }),
  ]);
  const righe = rosa.map((r) => ({
    giocatoreId: r.giocatoreId, categoria: r.categoria,
    nome: r.giocatore?.nome, ruolo: r.giocatore?.ruolo, eta: r.giocatore?.eta,
  }));
  return { rosa, righe, contratti };
}

async function scenarioAttivazione(nome, propostaId, mosse, extra) {
  const p = await caricaProposta(propostaId);
  p.mosse = mosse.map((m, i) => ({ id: 9000 + i, ...m }));

  const params = await parametriService.getAll();
  let esito = null;
  let dopo = null;
  let movimenti = null;
  let contratti = null;

  try {
    await prisma.$transaction(async (tx) => {
      esito = await _attiva(p, params, { tx, skipSideEffects: true });
      dopo = await snapshot(tx);
      movimenti = await tx.movimentoFinanziario.findMany({
        where: { fantaTeamId: TEAM }, orderBy: { id: 'desc' }, take: 4,
        select: { id: true, importo: true, causale: true, creditiPre: true, creditiPost: true },
      });
      contratti = await tx.contratto.findMany({
        where: { fantaTeamId: TEAM, valido: true }, orderBy: { id: 'desc' }, take: 3,
        select: { id: true, giocatoreId: true, prezzoAcquisto: true, importoOperazione: true, dataStipula: true, dataFine: true },
      });
      throw new Error('ROLLBACK_TEST');
    }, { timeout: 30000 });
  } catch (e) {
    if (e.message !== 'ROLLBACK_TEST') throw e;
  }

  console.log(`\n──── ${nome} ────`);
  if (extra) console.log('   ' + extra);
  console.log('   esito: ' + esito.esito + (esito.categoria ? ` (categoria ${esito.categoria})` : '') + (esito.motivo ? ` — ${esito.motivo}` : ''));
  console.log('   stipendio addebitato: ' + esito.stipendio);
  if (esito.taglioFatto) console.log(`   taglio: ${esito.taglioFatto} (penale ${esito.taglioPenale})`);
  for (const s of esito.svincoliEseguiti || []) {
    console.log(`   svincolo: ${s.giocatoreNome || '#' + s.giocatoreId} → ${s.esito}` +
      (s.esito === 'SVINCOLATO' ? ` (+${r2(s.rimborsoTotale)} M = ${r2(s.valore)} quote + ${r2(s.rimborsoStipendio)} stipendio)` : ` (${s.motivo})`));
  }
  for (const s of esito.spostamentiEseguiti || []) {
    console.log(`   spostamento: ${s.giocatoreNome || '#' + s.giocatoreId} ${s.da || ''} → ${s.a || ''} — ${s.esito}${s.motivo ? ' (' + s.motivo + ')' : ''}`);
  }
  console.log('   movimenti creati (in tx): ' + JSON.stringify(movimenti));
  console.log('   contratti validi più recenti (in tx): ' + JSON.stringify(contratti));
  console.log('   stato rosa/SF dentro la tx: ' + JSON.stringify(dopo));

  return { esito, dopo };
}

(async () => {
  const params = await parametriService.getAll();
  const prima  = await snapshot(prisma);
  const { rosa, righe, contratti } = await contestoRosa();

  const p166 = await caricaProposta(166);
  const p167 = await caricaProposta(167);

  console.log('══════════════════════════════════════════════════════════════════');
  console.log('  TEST A SECCO — svincolo inattivi + spostamenti su acquisti differiti');
  console.log('══════════════════════════════════════════════════════════════════');
  console.log('Fuso orario server: ' + Intl.DateTimeFormat().resolvedOptions().timeZone);
  console.log('\n=== DIAGNOSTICA DATE ===');
  for (const p of [p166, p167]) {
    console.log(`#${p.id} ${p.giocatore.nome}: differitaAl=${p.differitaAl.toISOString()} dataStipula=${p.dataStipula} ` +
      `meseAnno()=${sessioni.meseAnno(p.differitaAl)} chiaveRome()=${sessioni.chiaveRome(p.differitaAl)} ` +
      `isDecorrenzaEstiva()=${sessioni.isDecorrenzaEstiva(params, p.differitaAl)} status=${p.status}`);
  }

  console.log('\n=== STATO PRIMA (DB reale) ===');
  console.log(JSON.stringify(prima));

  const findG = (nome) => rosa.find((r) => r.giocatore?.nome === nome);

  // ── Rimborsi previsti ────────────────────────────────────────────────────
  const nunziante = contratti.find((c) => c.giocatore?.nome === 'Alessandro Nunziante');
  console.log('\n=== RIMBORSO SVINCOLO PREVISTO (Nunziante, contratto #' + nunziante.id + ') ===');
  console.log(JSON.stringify(await svincoloSvc.calcolaRimborsoSvincolo(prisma, nunziante, sessioni.meseAnno(p166.differitaAl))));

  // ── Validazione dichiarazioni (pura, nessuna scrittura) ──────────────────
  console.log('\n=== VALIDAZIONE MOSSE (stato finale) ===');
  const casi = [
    { nome: '#166 Sportiello con SOLO svincolo Nunziante (niente spostamento)', proposta: p166, svincoli: [nunziante.id], spost: [], taglio: null },
    { nome: '#166 Sportiello con svincolo Nunziante + Mascardi→U21',           proposta: p166, svincoli: [nunziante.id], spost: [findG('Diego Mascardi').giocatoreId], taglio: null },
    { nome: '#167 Osmajic senza mosse',                                        proposta: p167, svincoli: [], spost: [], taglio: null },
    { nome: '#167 Osmajic con svincolo Nunziante + Happonen→U21',              proposta: p167, svincoli: [nunziante.id], spost: [findG('Ukko Happonen').giocatoreId], taglio: null },
    { nome: '#167 Osmajic con taglio di un InRosa attivo (Carnesecchi)',       proposta: p167, svincoli: [], spost: [], taglio: contratti.find((c) => c.giocatore?.nome === 'Marco Carnesecchi').id },
  ];
  for (const c of casi) {
    const check = mosseSvc.validaMosse({
      params, rosaRighe: righe, contratti,
      nuovo: { giocatoreId: c.proposta.giocatore.id, ruolo: c.proposta.giocatore.ruolo, eta: c.proposta.giocatore.eta, categoria: c.proposta.categoria },
      svincoliContrattoIds: c.svincoli, spostamentiGiocatoreIds: c.spost, taglioContrattoId: c.taglio,
    });
    console.log(`\n• ${c.nome}`);
    console.log('  ok: ' + (check.errori.length === 0 ? 'SÌ' : 'NO') + (check.errori.length ? ' → ' + check.errori.join(' | ') : ''));
    console.log('  stato finale: ' + JSON.stringify(check.stato));
  }

  // ── Scenari di attivazione (transazione + rollback) ──────────────────────
  const mascardi = findG('Diego Mascardi');
  const happonen = findG('Ukko Happonen');

  await scenarioAttivazione(
    'SCENARIO A — #166 Sportiello: svincolo Nunziante + Mascardi InRosa→U21',
    166,
    [
      { tipo: 'SVINCOLO', contrattoId: nunziante.id, giocatoreId: nunziante.giocatoreId, daCategoria: 'U21' },
      { tipo: 'SPOSTAMENTO', giocatoreId: mascardi.giocatoreId, daCategoria: 'InRosa', aCategoria: 'U21' },
    ],
    'atteso: ATTIVATO in InRosa, +1.98 M di rimborso, stipendio 5% (0.04)'
  );

  await scenarioAttivazione(
    'SCENARIO B — #167 Osmajic SENZA mosse (come oggi)',
    167,
    [],
    'atteso: RILASCIATO (FuoriRosa 5/5)'
  );

  await scenarioAttivazione(
    'SCENARIO C — #167 Osmajic: svincolo Nunziante + Happonen FuoriRosa→U21',
    167,
    [
      { tipo: 'SVINCOLO', contrattoId: nunziante.id, giocatoreId: nunziante.giocatoreId, daCategoria: 'U21' },
      { tipo: 'SPOSTAMENTO', giocatoreId: happonen.giocatoreId, daCategoria: 'FuoriRosa', aCategoria: 'U21' },
    ],
    'atteso: ATTIVATO in FuoriRosa (ma NON può convivere con lo scenario A: lo slot U21 libero è uno solo)'
  );

  // ── Guard: svincolo di un giocatore tornato attivo → errore ──────────────
  console.log('\n──── SCENARIO D — guard: svincolo di un giocatore tornato attivo ────');
  try {
    await prisma.$transaction(async (tx) => {
      await svincoloSvc.eseguiSvincoloInattivoCore(
        tx,
        { ...nunziante, giocatore: { ...nunziante.giocatore, active: true } },
        { userId: 1, decorrenza: '01-2027' }
      );
      throw new Error('ROLLBACK_TEST');
    }, { timeout: 30000 });
    console.log('   ❌ il guard NON ha bloccato lo svincolo');
  } catch (e) {
    console.log(e.message === 'ROLLBACK_TEST'
      ? '   ❌ il guard NON ha bloccato lo svincolo'
      : `   ✅ bloccato correttamente: ${e.message}`);
  }

  // ── Render della pagina guida (solo lettura, nessuna scrittura) ──────────
  console.log('\n── RENDER GUIDA /fanta/proposte-asta/' + p166.id + '/prepara ──');
  try {
    const ejs   = require('ejs');
    const pathM = require('path');
    const ctrl  = require('../src/controllers/proposte-asta.controller');
    const user  = await prisma.user.findUnique({ where: { id: p166.userId }, include: { fantaTeam: true } });
    const reqFake = { params: { id: String(p166.id) }, user, query: {} };
    let locals = null;
    const resFake = {
      redirect: (u) => { throw new Error('REDIRECT ' + u); },
      render: (view, data) => { locals = { view, data }; },
    };
    await ctrl.showPrepara(reqFake, resFake);
    if (!locals) throw new Error('showPrepara non ha chiamato res.render');
    console.log('   view: ' + locals.view);
    const html = await ejs.renderFile(
      pathM.join(__dirname, '..', 'src', 'views', locals.view + '.ejs'),
      locals.data
    );
    console.log('   HTML generato: ' + html.length + ' caratteri');
    for (const needle of ['Prepara l\'acquisto', 'Marco Sportiello', 'Alessandro Nunziante', 'Diego Mascardi', 'proiezione-tot', 'svincoliContrattoIds', 'spostamentiGiocatoreIds']) {
      console.log('   ' + (html.includes(needle) ? '✓' : '✗') + ' ' + needle);
    }
  } catch (e) {
    console.log('   ❌ errore render guida: ' + e.message);
  }

  // ── Render della lista proposte (solo template, dati read-only) ──────────
  console.log('\n── RENDER /fanta/proposte-asta (template) ──');
  try {
    const ejs   = require('ejs');
    const pathM = require('path');
    const userFull = await prisma.user.findUnique({ where: { id: p166.userId }, include: { fantaTeam: true } });
    const proposteT = await prisma.propostaContrattoAsta.findMany({
      where: { userId: p166.userId },
      include: {
        giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true } },
        mosse:     { include: { giocatore: { select: { nome: true } } } },
      },
      orderBy: [{ status: 'asc' }, { scadenzaAt: 'asc' }],
    });
    const rosaT = await prisma.rosaGiocatore.findMany({ where: { fantaTeamId: TEAM } });
    const nIn = rosaT.filter((r) => r.categoria === 'InRosa').length;
    const nFr = rosaT.filter((r) => r.categoria === 'FuoriRosa').length;
    const nU  = rosaT.filter((r) => r.categoria === 'U21').length;
    const rosaInfo = { totale: nIn + nFr + nU, maxTotale: 32, inRosa: nIn, fuoriRosa: nFr, maxFuoriRosa: 5, u21: nU, maxU21: 2 };
    const html2 = await ejs.renderFile(
      pathM.join(__dirname, '..', 'src', 'views', 'fanta', 'proposte-asta.ejs'),
      { currentUser: userFull, proposte: proposteT, rosaInfo, durataMin: 1, durataMax: 3, error: null, message: null }
    );
    console.log('   HTML generato: ' + html2.length + ' caratteri');
    for (const needle of ['Marco Sportiello', 'Milutin Osmajic', 'Prepara l\'acquisto', 'Rivedi le mosse', 'Nessuna mossa dichiarata']) {
      console.log('   ' + (html2.includes(needle) ? '✓' : '✗') + ' ' + needle);
    }
  } catch (e) {
    console.log('   ❌ errore render lista: ' + e.message);
  }

  // ── Persistenza mosse (dentro tx + rollback): tabella + replace idempotente ──
  console.log('\n── SALVATAGGIO MOSSE (tx + rollback) ──');
  try {
    await prisma.$transaction(async (tx) => {
      await mosseSvc.salvaMosse(tx, p166.id, {
        svincoli: [{ contratto: { id: nunziante.id }, giocatoreId: nunziante.giocatoreId, daCategoria: 'U21', importo: 1.89 }],
        spostamenti: [{ giocatoreId: mascardi.giocatoreId, daCategoria: 'InRosa', aCategoria: 'U21' }],
      });
      const rows = await tx.propostaMossaRosa.findMany({ where: { propostaId: p166.id }, orderBy: { id: 'asc' } });
      console.log('   dopo 1° salvataggio: ' + JSON.stringify(rows.map((r) => ({ id: r.id, tipo: r.tipo, contrattoId: r.contrattoId, giocatoreId: r.giocatoreId, da: r.daCategoria, a: r.aCategoria, importo: r.importo }))));
      // secondo salvataggio: deve SOSTITUIRE (niente duplicati)
      await mosseSvc.salvaMosse(tx, p166.id, {
        svincoli: [{ contratto: { id: nunziante.id }, giocatoreId: nunziante.giocatoreId, daCategoria: 'U21', importo: 1.89 }],
        spostamenti: [],
      });
      const rows2 = await tx.propostaMossaRosa.findMany({ where: { propostaId: p166.id } });
      console.log('   dopo 2° salvataggio: ' + rows2.length + ' riga/e (atteso 1, senza duplicati)');
      throw new Error('ROLLBACK_TEST');
    }, { timeout: 30000 });
  } catch (e) {
    if (e.message !== 'ROLLBACK_TEST') console.log('   ❌ ' + e.message);
  }

  // ── Verifica finale: il DB reale non è cambiato ──────────────────────────
  const dopoReale = await snapshot(prisma);
  console.log('\n=== STATO DOPO (DB reale, fuori dalle transazioni) ===');
  console.log(JSON.stringify(dopoReale));
  const d = diff(prima, dopoReale);
  console.log(d.length === 0
    ? '\n✅ NESSUNA MODIFICA AL DB: stato identico prima/dopo il test.'
    : '\n❌ ATTENZIONE, il DB è cambiato: ' + d.join(' | '));

  await prisma.$disconnect();
  process.exit(d.length === 0 ? 0 : 2);
})().catch(async (e) => {
  console.error('ERRORE TEST:', e);
  try { await prisma.$disconnect(); } catch (_) {}
  process.exit(1);
});
