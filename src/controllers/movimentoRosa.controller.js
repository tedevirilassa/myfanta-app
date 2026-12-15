'use strict';

const prisma = require('../lib/prisma');
const parametriService = require('../services/parametri.service');
const { sendNotifEmail } = require('../services/email.service');
const { createNotificaBanner } = require('../services/notifiche.service');

const ROLE_MAX   = { P: 3, D: 8, C: 8, A: 6 };
const ROLE_LABEL = { P: 'Portieri', D: 'Difensori', C: 'Centrocampisti', A: 'Attaccanti' };

// ── Helper: GG-MM → Date dell'anno corrente (o successivo se necessario) ───
function _parseGGMM(ggmm, anno) {
  const [gg, mm] = (ggmm || '').split('-').map(Number);
  return new Date(anno, mm - 1, gg, 0, 0, 0);
}

// ── Helper: controlla se siamo nel periodo mercato real-time ────────────────
// Il periodo è: dopo la fine del mercato estivo, prima dell'inizio di quello invernale
function _isPeriodoMercatoRT(params) {
  const oggi = new Date();
  const anno = oggi.getFullYear();

  const fineEst = _parseGGMM(params.mercato_estivo_fine   || '15-09', anno);
  fineEst.setHours(23, 59, 59, 999);

  let iniInv = _parseGGMM(params.mercato_invernale_inizio || '01-01', anno);
  // Se inizio invernale cade prima della fine estiva nello stesso anno → è il prossimo anno
  if (iniInv <= fineEst) {
    iniInv = _parseGGMM(params.mercato_invernale_inizio || '01-01', anno + 1);
  }

  return oggi > fineEst && oggi < iniInv;
}

// ── Helper: inizio del periodo RT corrente (per query storico swap) ─────────
function _inizioPeriodoRT(params) {
  const oggi = new Date();
  const anno = oggi.getFullYear();
  const fineEst = _parseGGMM(params.mercato_estivo_fine || '15-09', anno);
  fineEst.setHours(23, 59, 59, 999);
  // Il giorno dopo la fine del mercato estivo è l'inizio del periodo RT
  const inizioRT = new Date(fineEst.getTime() + 1000);
  return inizioRT;
}

// ── Helper: giocatori già spostati nel periodo RT corrente per un team ──────
async function _giocatoriGiaSpostati(fantaTeamId, params) {
  const inizioPeriodo = _inizioPeriodoRT(params);
  const records = await prisma.richiestaMovimentoRosa.findMany({
    where: {
      fantaTeamId,
      tipo: 'MERCATO_RT',
      stato: 'APPROVATO',
      createdAt: { gte: inizioPeriodo },
    },
    select: { giocatoreEntraId: true, giocatoreEsceId: true },
  });
  const ids = new Set();
  records.forEach(r => { ids.add(r.giocatoreEntraId); ids.add(r.giocatoreEsceId); });
  return ids;
}

// ══════════════════════════════════════════════════════════════════════════════
// GET /fanta/movimenti-rosa
// ══════════════════════════════════════════════════════════════════════════════
async function showMovimentiRosa(req, res) {
  const myTeam = req.user.fantaTeam;
  if (!myTeam) return res.redirect('/fanta/classifica');

  const params = await parametriService.getAll();
  const periodoRT = _isPeriodoMercatoRT(params);

  // Rosa attuale
  const rosaRaw = await prisma.rosaGiocatore.findMany({
    where: { fantaTeamId: myTeam.id },
    include: { giocatore: { select: { id: true, nome: true, ruolo: true, eta: true } } },
    orderBy: { giocatore: { nome: 'asc' } },
  });

  const inRosa    = rosaRaw.filter(r => r.categoria === 'InRosa');
  const fuoriRosa = rosaRaw.filter(r => r.categoria === 'FuoriRosa');
  const u21       = rosaRaw.filter(r => r.categoria === 'U21');

  // Giocatori già spostati nel periodo RT (bloccati da re-swap)
  const giaSpostati = periodoRT ? await _giocatoriGiaSpostati(myTeam.id, params) : new Set();

  // Richieste infortunio recenti di questo team
  const richiesteRecenti = await prisma.richiestaMovimentoRosa.findMany({
    where: { fantaTeamId: myTeam.id, tipo: 'INFORTUNIO' },
    include: {
      giocatoreEntra: { select: { nome: true, ruolo: true } },
      giocatoreEsce:  { select: { nome: true, ruolo: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 10,
  });

  res.render('fanta/movimenti-rosa', {
    currentUser: req.user,
    myTeam,
    inRosa,
    fuoriRosa,
    u21,
    periodoRT,
    giaSpostati: [...giaSpostati],
    richiesteRecenti,
    error:   req.query.error   ? decodeURIComponent(req.query.error)   : null,
    success: req.query.success ? decodeURIComponent(req.query.success) : null,
  });
}

// ══════════════════════════════════════════════════════════════════════════════
// POST /fanta/movimenti-rosa
// ══════════════════════════════════════════════════════════════════════════════
async function creaMovimento(req, res) {
  const myTeam = req.user.fantaTeam;
  if (!myTeam) return res.status(403).json({ ok: false, error: 'Nessun FantaTeam associato.' });

  const tipo             = (req.body.tipo || '').trim();
  const giocatoreEntraId = parseInt(req.body.giocatoreEntraId, 10);
  const giocatoreEsceId  = parseInt(req.body.giocatoreEsceId, 10);
  const note             = (req.body.note || '').trim() || null;

  if (!['INFORTUNIO', 'MERCATO_RT'].includes(tipo)) {
    return res.redirect('/fanta/movimenti-rosa?error=' + encodeURIComponent('Tipo di movimento non valido.'));
  }
  if (!giocatoreEntraId || !giocatoreEsceId || giocatoreEntraId === giocatoreEsceId) {
    return res.redirect('/fanta/movimenti-rosa?error=' + encodeURIComponent('Seleziona due giocatori diversi.'));
  }

  const params = await parametriService.getAll();

  // Periodo RT: solo nei periodi corretti
  if (tipo === 'MERCATO_RT' && !_isPeriodoMercatoRT(params)) {
    return res.redirect('/fanta/movimenti-rosa?error=' + encodeURIComponent('Non siamo nel periodo mercato real-time.'));
  }

  // Carica entrambi i record rosa
  const [rosaEntra, rosaEsce] = await Promise.all([
    prisma.rosaGiocatore.findUnique({
      where: { fantaTeamId_giocatoreId: { fantaTeamId: myTeam.id, giocatoreId: giocatoreEntraId } },
      include: { giocatore: { select: { nome: true, ruolo: true, eta: true } } },
    }),
    prisma.rosaGiocatore.findUnique({
      where: { fantaTeamId_giocatoreId: { fantaTeamId: myTeam.id, giocatoreId: giocatoreEsceId } },
      include: { giocatore: { select: { nome: true, ruolo: true, eta: true } } },
    }),
  ]);

  if (!rosaEntra) return res.redirect('/fanta/movimenti-rosa?error=' + encodeURIComponent('Giocatore da inserire non trovato nella tua rosa.'));
  if (!rosaEsce)  return res.redirect('/fanta/movimenti-rosa?error=' + encodeURIComponent('Giocatore da togliere non trovato nella tua rosa.'));

  if (!['FuoriRosa', 'U21'].includes(rosaEntra.categoria)) {
    return res.redirect('/fanta/movimenti-rosa?error=' + encodeURIComponent(`${rosaEntra.giocatore.nome} deve essere in FuoriRosa o U21 per poter entrare in rosa.`));
  }
  if (rosaEsce.categoria !== 'InRosa') {
    return res.redirect('/fanta/movimenti-rosa?error=' + encodeURIComponent(`${rosaEsce.giocatore.nome} deve essere in Rosa (slot titolari) per essere sostituito.`));
  }

  // Stesso ruolo
  if (rosaEntra.giocatore.ruolo !== rosaEsce.giocatore.ruolo) {
    return res.redirect('/fanta/movimenti-rosa?error=' + encodeURIComponent(
      `Ruoli incompatibili: ${rosaEntra.giocatore.nome} è ${ROLE_LABEL[rosaEntra.giocatore.ruolo] || rosaEntra.giocatore.ruolo}, ` +
      `${rosaEsce.giocatore.nome} è ${ROLE_LABEL[rosaEsce.giocatore.ruolo] || rosaEsce.giocatore.ruolo}.`
    ));
  }

  // Caso MERCATO_RT: blocco re-swap
  if (tipo === 'MERCATO_RT') {
    const giaSpostati = await _giocatoriGiaSpostati(myTeam.id, params);
    if (giaSpostati.has(giocatoreEntraId) || giaSpostati.has(giocatoreEsceId)) {
      return res.redirect('/fanta/movimenti-rosa?error=' + encodeURIComponent(
        'Uno o entrambi i giocatori selezionati sono già stati spostati nel periodo corrente e non possono essere rimossi di nuovo.'
      ));
    }

    // Slot: chi esce da In Rosa va in Fuori Rosa. Se il Fuori Rosa è pieno lo
    // scambio resta possibile solo se chi entra libera proprio lo slot U21
    // (uscente con età ≤ 21) oppure se chi entra arrivava dal Fuori Rosa.
    const rosaCompleta = await prisma.rosaGiocatore.findMany({
      where:  { fantaTeamId: myTeam.id },
      select: { categoria: true },
    });
    const maxFuoriRosa   = parseInt(params.rosa_max_fuorirosa || '5', 10);
    const fuoriRosaCount = rosaCompleta.filter(r => r.categoria === 'FuoriRosa').length;

    let categoriaUscente = 'FuoriRosa';
    if (fuoriRosaCount >= maxFuoriRosa && rosaEntra.categoria !== 'FuoriRosa') {
      if (rosaEsce.giocatore.eta != null && rosaEsce.giocatore.eta <= 21) {
        categoriaUscente = 'U21';
      } else {
        return res.redirect('/fanta/movimenti-rosa?error=' + encodeURIComponent(
          `Fuori Rosa al completo (${fuoriRosaCount}/${maxFuoriRosa}): ${rosaEsce.giocatore.nome} non può essere retrocesso ` +
          `(età ${rosaEsce.giocatore.eta ?? '—'}). Sposta prima in U21 un Fuori Rosa con età ≤ 21 dalla pagina della rosa.`
        ));
      }
    }

    // Auto-approva ed esegui lo swap
    const [_, record] = await prisma.$transaction([
      prisma.rosaGiocatore.update({
        where: { fantaTeamId_giocatoreId: { fantaTeamId: myTeam.id, giocatoreId: giocatoreEntraId } },
        data: { categoria: 'InRosa' },
      }),
      prisma.rosaGiocatore.update({
        where: { fantaTeamId_giocatoreId: { fantaTeamId: myTeam.id, giocatoreId: giocatoreEsceId } },
        data: { categoria: categoriaUscente },
      }),
      prisma.richiestaMovimentoRosa.create({
        data: {
          fantaTeamId:      myTeam.id,
          tipo:             'MERCATO_RT',
          stato:            'APPROVATO',
          giocatoreEntraId,
          giocatoreEsceId,
          note,
          processedAt:      new Date(),
        },
      }),
    ]);

    return res.redirect('/fanta/movimenti-rosa?success=' + encodeURIComponent(
      `✅ Spostamento effettuato: ${rosaEntra.giocatore.nome} → In Rosa, ${rosaEsce.giocatore.nome} → ${categoriaUscente === 'U21' ? 'U21' : 'Fuori Rosa'}.`
    ));
  }

  // Caso INFORTUNIO: crea richiesta PENDING
  if (tipo === 'INFORTUNIO' && !note) {
    return res.redirect('/fanta/movimenti-rosa?error=' + encodeURIComponent('Inserisci una nota con i dettagli dell\'infortunio.'));
  }

  // Verifica che non ci sia già una richiesta PENDING per gli stessi giocatori
  const pendingEsistente = await prisma.richiestaMovimentoRosa.findFirst({
    where: {
      fantaTeamId: myTeam.id,
      tipo: 'INFORTUNIO',
      stato: 'PENDING',
      OR: [
        { giocatoreEntraId },
        { giocatoreEsceId },
        { giocatoreEntraId: giocatoreEsceId },
        { giocatoreEsceId: giocatoreEntraId },
      ],
    },
  });
  if (pendingEsistente) {
    return res.redirect('/fanta/movimenti-rosa?error=' + encodeURIComponent('Hai già una richiesta in attesa per uno di questi giocatori.'));
  }

  await prisma.richiestaMovimentoRosa.create({
    data: {
      fantaTeamId: myTeam.id,
      tipo:        'INFORTUNIO',
      stato:       'PENDING',
      giocatoreEntraId,
      giocatoreEsceId,
      note,
    },
  });

  // Notifica agli admin (banner + email)
  const admins = await prisma.user.findMany({
    where: { role: 'ADMIN', isActive: true },
    select: { id: true, email: true, nickname: true },
  });
  const linkAdmin = `${process.env.FRONTEND_BASE_URL || `http://localhost:${process.env.PORT || 3000}`}/admin/movimenti-rosa`;
  for (const admin of admins) {
    sendNotifEmail(
      admin.id,
      `[FantaLega] 🏥 Richiesta sostituzione infortunio — ${myTeam.nome}`,
      `<p>Il presidente di <strong>${myTeam.nome}</strong> ha richiesto una sostituzione per infortunio:</p>
      <ul>
        <li><strong>Entra in Rosa:</strong> ${rosaEntra.giocatore.nome} (${rosaEntra.giocatore.ruolo})</li>
        <li><strong>Esce a Fuori Rosa:</strong> ${rosaEsce.giocatore.nome} (${rosaEsce.giocatore.ruolo})</li>
        <li><strong>Nota:</strong> ${note}</li>
      </ul>
      <p><a href="${linkAdmin}">Vai alle richieste movimenti rosa</a></p>`
    ).catch(() => {});

    createNotificaBanner(
      admin.id,
      `🏥 ${myTeam.nome}: richiesta sostituzione per infortunio — ${rosaEntra.giocatore.nome} entra, ${rosaEsce.giocatore.nome} esce.`,
      '/admin/movimenti-rosa'
    ).catch(() => {});
  }

  return res.redirect('/fanta/movimenti-rosa?success=' + encodeURIComponent('✅ Richiesta inviata. L\'admin la processerà a breve.'));
}

// ══════════════════════════════════════════════════════════════════════════════
// GET /admin/movimenti-rosa
// ══════════════════════════════════════════════════════════════════════════════
async function showMovimentiRosaAdmin(req, res) {
  const include = {
    fantaTeam:     { select: { id: true, nome: true, user: { select: { nickname: true } } } },
    giocatoreEntra: { select: { id: true, nome: true, ruolo: true } },
    giocatoreEsce:  { select: { id: true, nome: true, ruolo: true } },
    admin:          { select: { nickname: true } },
  };

  const [pending, recenti] = await Promise.all([
    prisma.richiestaMovimentoRosa.findMany({
      where:   { tipo: 'INFORTUNIO', stato: 'PENDING' },
      include,
      orderBy: { createdAt: 'asc' },
    }),
    prisma.richiestaMovimentoRosa.findMany({
      where:   { stato: { not: 'PENDING' } },
      include,
      orderBy: { processedAt: 'desc' },
      take:    30,
    }),
  ]);

  res.render('admin/movimenti-rosa', {
    currentUser: req.user,
    pending,
    recenti,
    error:   req.query.error   ? decodeURIComponent(req.query.error)   : null,
    success: req.query.success ? decodeURIComponent(req.query.success) : null,
  });
}

// ══════════════════════════════════════════════════════════════════════════════
// POST /admin/movimenti-rosa/:id/approva
// ══════════════════════════════════════════════════════════════════════════════
async function approvaMovimento(req, res) {
  const id        = parseInt(req.params.id, 10);
  const adminNote = (req.body.adminNote || '').trim() || null;

  const richiesta = await prisma.richiestaMovimentoRosa.findUnique({
    where:   { id },
    include: {
      fantaTeam:     { include: { user: { select: { id: true, nickname: true } } } },
      giocatoreEntra: { select: { nome: true, ruolo: true } },
      giocatoreEsce:  { select: { nome: true, ruolo: true } },
    },
  });

  if (!richiesta || richiesta.stato !== 'PENDING') {
    return res.redirect('/admin/movimenti-rosa?error=' + encodeURIComponent('Richiesta non trovata o già processata.'));
  }

  // Esegui swap nella stessa transazione
  await prisma.$transaction([
    prisma.rosaGiocatore.update({
      where: { fantaTeamId_giocatoreId: { fantaTeamId: richiesta.fantaTeamId, giocatoreId: richiesta.giocatoreEntraId } },
      data:  { categoria: 'InRosa' },
    }),
    prisma.rosaGiocatore.update({
      where: { fantaTeamId_giocatoreId: { fantaTeamId: richiesta.fantaTeamId, giocatoreId: richiesta.giocatoreEsceId } },
      data:  { categoria: 'FuoriRosa' },
    }),
    prisma.richiestaMovimentoRosa.update({
      where: { id },
      data:  { stato: 'APPROVATO', adminId: req.user.id, adminNote, processedAt: new Date() },
    }),
  ]);

  // Notifica al presidente
  if (richiesta.fantaTeam.user?.id) {
    sendNotifEmail(
      richiesta.fantaTeam.user.id,
      `[FantaLega] ✅ Sostituzione infortunio approvata`,
      `<p>La tua richiesta di sostituzione è stata <strong>approvata</strong>:</p>
      <ul>
        <li><strong>${richiesta.giocatoreEntra.nome}</strong> è ora in Rosa</li>
        <li><strong>${richiesta.giocatoreEsce.nome}</strong> è ora in Fuori Rosa</li>
      </ul>
      ${adminNote ? `<p><strong>Nota admin:</strong> ${adminNote}</p>` : ''}`,
      'rosa_movimenti'
    ).catch(() => {});

    createNotificaBanner(
      richiesta.fantaTeam.user.id,
      `✅ Sostituzione infortunio approvata: ${richiesta.giocatoreEntra.nome} entra, ${richiesta.giocatoreEsce.nome} esce.`,
      '/fanta/movimenti-rosa',
      'rosa_movimenti'
    ).catch(() => {});
  }

  return res.redirect('/admin/movimenti-rosa?success=' + encodeURIComponent('Sostituzione approvata ed eseguita.'));
}

// ══════════════════════════════════════════════════════════════════════════════
// POST /admin/movimenti-rosa/:id/rifiuta
// ══════════════════════════════════════════════════════════════════════════════
async function rifiutaMovimento(req, res) {
  const id        = parseInt(req.params.id, 10);
  const adminNote = (req.body.adminNote || '').trim() || null;

  const richiesta = await prisma.richiestaMovimentoRosa.findUnique({
    where:   { id },
    include: {
      fantaTeam:     { include: { user: { select: { id: true } } } },
      giocatoreEntra: { select: { nome: true } },
      giocatoreEsce:  { select: { nome: true } },
    },
  });

  if (!richiesta || richiesta.stato !== 'PENDING') {
    return res.redirect('/admin/movimenti-rosa?error=' + encodeURIComponent('Richiesta non trovata o già processata.'));
  }

  await prisma.richiestaMovimentoRosa.update({
    where: { id },
    data:  { stato: 'RIFIUTATO', adminId: req.user.id, adminNote, processedAt: new Date() },
  });

  if (richiesta.fantaTeam.user?.id) {
    sendNotifEmail(
      richiesta.fantaTeam.user.id,
      `[FantaLega] ❌ Sostituzione infortunio rifiutata`,
      `<p>La tua richiesta di sostituzione (<strong>${richiesta.giocatoreEntra.nome}</strong> al posto di <strong>${richiesta.giocatoreEsce.nome}</strong>) è stata <strong>rifiutata</strong>.</p>
      ${adminNote ? `<p><strong>Motivazione:</strong> ${adminNote}</p>` : ''}`,
      'rosa_movimenti'
    ).catch(() => {});

    createNotificaBanner(
      richiesta.fantaTeam.user.id,
      `❌ Sostituzione infortunio rifiutata: ${richiesta.giocatoreEntra.nome} / ${richiesta.giocatoreEsce.nome}.`,
      '/fanta/movimenti-rosa',
      'rosa_movimenti'
    ).catch(() => {});
  }

  return res.redirect('/admin/movimenti-rosa?success=' + encodeURIComponent('Richiesta rifiutata.'));
}

module.exports = {
  showMovimentiRosa,
  creaMovimento,
  showMovimentiRosaAdmin,
  approvaMovimento,
  rifiutaMovimento,
};
