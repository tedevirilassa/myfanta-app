// src/controllers/richiesta-taglio.controller.js
'use strict';

const prisma = require('../lib/prisma');
const { eseguiTaglioCore } = require('../services/taglio.service');
const { sendNotifEmail } = require('../services/email.service');
const { createNotificaBanner } = require('../services/notifiche.service');
const { calcolaPenaleTaglio } = require('../utils/contractUtils');
const parametriService = require('../services/parametri.service');

const ESUBERO_DEADLINE_GIORNI = 7;

// ── Helper: slot che gli acquisti in attesa occuperanno a breve ──────────────
// Le proposte d'asta vinte ma non ancora confermate (status PENDING) occuperanno
// uno slot ciascuna: se la rosa è già al limite il presidente deve tagliare un
// giocatore PRIMA di poterle confermare (confermaProposta blocca con "Rosa
// piena" e rimanda qui). Le richieste di taglio P2P sono già dichiarate in fase
// di offerta (RichiestaTaglio collegata alla trattativa), quindi non si contano.
async function _slotInArrivo(fantaTeamId) {
  return prisma.propostaContrattoAsta.count({
    where: { fantaTeamId, status: 'PENDING' },
  });
}

// ── Helper: penale per un contratto ──────────────────────────────────────────
// Regola di lega centralizzata in `contractUtils.calcolaPenaleTaglio`:
// 1 anno residuo → 0 penali; 2+ anni → 1 annualità di stipendio per anno oltre il primo.
function _calcolaPenale(contratto) {
  return calcolaPenaleTaglio(contratto);
}

// ── GET /fanta/esuberi ───────────────────────────────────────────────────────
async function showEsuberi(req, res) {
  const myTeam = req.user.fantaTeam;
  if (!myTeam) return res.redirect('/fanta/my-team');

  const params      = await parametriService.getAll();
  const maxInRosa   = parseInt(params.rosa_max_giocatori || '25', 10);
  const maxFuori    = parseInt(params.rosa_max_fuorirosa || '5',  10);
  const maxU21      = parseInt(params.rosa_max_under21   || '2',  10);
  const maxTotale   = maxInRosa + maxFuori + maxU21;

  const contratti = await prisma.contratto.findMany({
    where:   { fantaTeamId: myTeam.id, tipo: 'Acquisto', valido: true },
    include: { giocatore: { select: { nome: true, ruolo: true } } },
    orderBy: { giocatore: { nome: 'asc' } },
  });

  const totale       = contratti.length;
  const slotInArrivo = await _slotInArrivo(myTeam.id);
  // Esubero = giocatori già in rosa + slot che gli acquisti in arrivo occuperanno,
  // meno il limite massimo. Serve a coprire anche il caso "rosa esattamente piena
  // (32/32) + acquisto vinto all'asta da confermare" → 1 taglio necessario.
  const esubero      = Math.max(0, totale + slotInArrivo - maxTotale);

  // Richieste già inviate (PENDING o CONDIZIONALE)
  const richiesteAttive = await prisma.richiestaTaglio.findMany({
    where:   { fantaTeamId: myTeam.id, stato: { in: ['PENDING', 'CONDIZIONALE'] } },
    select:  { contrattoId: true, stato: true, esuberoScadenzaAt: true },
  });
  const contrattiConRichiesta = new Set(richiesteAttive.map(r => r.contrattoId));

  const lista = contratti.map(c => {
    const { anniRim, stipendio, penale } = _calcolaPenale(c);
    return {
      contrattoId: c.id,
      nome:        c.giocatore.nome,
      ruolo:       c.giocatore.ruolo,
      anniRim, stipendio, penale,
      haRichiesta: contrattiConRichiesta.has(c.id),
    };
  });

  // Le richieste già coperte da un taglio pendente non vanno richieste di nuovo
  const esuberoDaRichiedere = Math.max(0, esubero - lista.filter(g => g.haRichiesta).length);

  res.render('fanta/esuberi', {
    currentUser: req.user,
    myTeam,
    totale,
    maxTotale,
    slotInArrivo,
    esubero,
    esuberoDaRichiedere,
    lista,
    richiesteAttive,
    error:   req.query.error   ? decodeURIComponent(req.query.error)   : null,
    message: req.query.message ? decodeURIComponent(req.query.message) : null,
  });
}

// ── POST /fanta/esuberi ──────────────────────────────────────────────────────
// Il presidente dichiara quali giocatori tagliare per risolvere l'esubero.
async function creaEsuberoRichieste(req, res) {
  const myTeam = req.user.fantaTeam;
  if (!myTeam) return res.status(403).json({ ok: false, error: 'Nessun FantaTeam associato.' });

  const ids = [].concat(req.body.contrattoIds || []).map(v => parseInt(v, 10)).filter(n => !isNaN(n));
  if (ids.length === 0) {
    return res.redirect('/fanta/esuberi?error=' + encodeURIComponent('Seleziona almeno un giocatore da tagliare.'));
  }

  const params    = await parametriService.getAll();
  const maxInRosa = parseInt(params.rosa_max_giocatori || '25', 10);
  const maxFuori  = parseInt(params.rosa_max_fuorirosa || '5',  10);
  const maxU21    = parseInt(params.rosa_max_under21   || '2',  10);
  const maxTotale = maxInRosa + maxFuori + maxU21;

  const totale       = await prisma.contratto.count({ where: { fantaTeamId: myTeam.id, tipo: 'Acquisto', valido: true } });
  const slotInArrivo = await _slotInArrivo(myTeam.id);
  const esubero      = Math.max(0, totale + slotInArrivo - maxTotale);

  // Scalare le richieste già inviate (PENDING/CONDIZIONALE): non vanno duplicate
  const richiesteAttiveCount = await prisma.richiestaTaglio.count({
    where: { fantaTeamId: myTeam.id, stato: { in: ['PENDING', 'CONDIZIONALE'] } },
  });
  const esuberoDaRichiedere = Math.max(0, esubero - richiesteAttiveCount);

  if (ids.length > esuberoDaRichiedere) {
    return res.redirect('/fanta/esuberi?error=' + encodeURIComponent(
      `Stai richiedendo ${ids.length} tagli ma servono solo ${esuberoDaRichiedere} slot da liberare` +
      (slotInArrivo > 0 ? ` (inclusi ${slotInArrivo} acquisti dall'asta ancora da confermare).` : '.')
    ));
  }

  const scadenza = new Date(Date.now() + ESUBERO_DEADLINE_GIORNI * 24 * 60 * 60 * 1000);
  const creati   = [];

  for (const contrattoId of ids) {
    const contratto = await prisma.contratto.findFirst({
      where:   { id: contrattoId, fantaTeamId: myTeam.id, tipo: 'Acquisto', valido: true },
      include: { giocatore: { select: { id: true, nome: true, ruolo: true } } },
    });
    if (!contratto) continue;

    const esistente = await prisma.richiestaTaglio.findFirst({
      where: { contrattoId, stato: { in: ['PENDING', 'CONDIZIONALE'] } },
    });
    if (esistente) continue;

    const r = await prisma.richiestaTaglio.create({
      data: {
        contrattoId,
        fantaTeamId:      myTeam.id,
        giocatoreId:      contratto.giocatoreId,
        stato:            'PENDING',
        esuberoScadenzaAt: scadenza,
      },
    });
    creati.push({ r, contratto });
  }

  if (creati.length === 0) {
    return res.redirect('/fanta/esuberi?error=' + encodeURIComponent('Nessuna nuova richiesta creata (già esistenti o contratti non validi).'));
  }

  // Notifica admin
  const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true } });
  const nomi   = creati.map(c => `${c.contratto.giocatore.nome} [${c.contratto.giocatore.ruolo}]`).join(', ');
  const link   = `${process.env.FRONTEND_BASE_URL || 'http://localhost:3000'}/admin/richieste-taglio`;
  for (const admin of admins) {
    sendNotifEmail(
      admin.id,
      `[FantaLega] ✂ Richiesta esubero da ${req.user.nickname || req.user.email}`,
      `<p>Il presidente <strong>${req.user.nickname || req.user.email}</strong> (team <strong>${myTeam.nome}</strong>)
       ha richiesto il taglio per risolvere un esubero: <strong>${nomi}</strong>.</p>
       <p>âš ï¸ Scadenza: <strong>${scadenza.toLocaleDateString('it-IT')}</strong></p>
       <p><a href="${link}">Vai alle richieste di taglio</a></p>`
    ).catch(() => {});
  }

  return res.redirect('/fanta/esuberi?message=' + encodeURIComponent(`${creati.length} richiesta/e inviata/e all'admin. Scadenza: ${scadenza.toLocaleDateString('it-IT')}.`));
}

// ── POST /fanta/richiesta-taglio ─────────────────────────────────────────────
async function creaRichiesta(req, res) {
  const myTeam = req.user.fantaTeam;
  if (!myTeam) return res.status(403).json({ ok: false, error: 'Nessun FantaTeam associato.' });

  const contrattoId = parseInt(req.body.contrattoId, 10);
  if (isNaN(contrattoId)) {
    return res.status(400).json({ ok: false, error: 'contrattoId non valido.' });
  }

  const contratto = await prisma.contratto.findUnique({
    where:   { id: contrattoId },
    include: { giocatore: { select: { id: true, nome: true, ruolo: true } } },
  });

  if (!contratto || !contratto.valido) {
    return res.status(400).json({ ok: false, error: 'Contratto non trovato o non valido.' });
  }
  if (contratto.fantaTeamId !== myTeam.id) {
    return res.status(403).json({ ok: false, error: 'Contratto non appartiene al tuo team.' });
  }
  if (contratto.tipo !== 'Acquisto') {
    return res.status(400).json({ ok: false, error: 'Solo contratti di tipo Acquisto possono essere tagliati.' });
  }

  const esistente = await prisma.richiestaTaglio.findFirst({
    where: { contrattoId, stato: 'PENDING' },
  });
  if (esistente) {
    return res.status(400).json({ ok: false, error: 'Esiste già una richiesta di taglio pendente per questo giocatore.' });
  }

  const richiesta = await prisma.richiestaTaglio.create({
    data: { contrattoId, fantaTeamId: myTeam.id, giocatoreId: contratto.giocatoreId },
  });

  const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true } });
  const _linkTagli = `${process.env.FRONTEND_BASE_URL || 'http://localhost:3000'}/admin/richieste-taglio`;
  for (const admin of admins) {
    sendNotifEmail(
      admin.id,
      `[FantaLega] ✂ Richiesta di taglio da ${req.user.nickname || req.user.email}`,
      `<p>Il presidente <strong>${req.user.nickname || req.user.email}</strong> (team <strong>${myTeam.nome}</strong>)
       ha richiesto il taglio di <strong>${contratto.giocatore.nome}</strong>
       [${contratto.giocatore.ruolo}] perché la rosa è al limite massimo.</p>
       <p><a href="${_linkTagli}">Vai alle richieste di taglio</a></p>`
    ).catch(() => {});
    createNotificaBanner(
      admin.id,
      `✂ ${myTeam.nome} ha richiesto il taglio di ${contratto.giocatore.nome} [${contratto.giocatore.ruolo}].`,
      '/admin/richieste-taglio'
    ).catch(() => {});
  }

  return res.status(201).json({ ok: true, richiestaId: richiesta.id, giocatoreNome: contratto.giocatore.nome });
}

// ── GET /admin/richieste-taglio ──────────────────────────────────────────────
async function listAdmin(req, res) {
  const richieste = await prisma.richiestaTaglio.findMany({
    orderBy: [{ stato: 'asc' }, { createdAt: 'desc' }],
    include: {
      giocatore:  { select: { nome: true, ruolo: true } },
      fantaTeam:  { select: { nome: true, user: { select: { nickname: true, email: true } } } },
      contratto:  { select: { importoOperazione: true, dataFine: true, durataContratto: true } },
      trattativa: { select: { id: true, giocatore: { select: { nome: true } }, stato: true } },
    },
  });

  const richiesteWithPenale = richieste.map(r => {
    const { anniRim, stipendio, penale } = _calcolaPenale(r.contratto || {});
    const scaduta = r.esuberoScadenzaAt && new Date(r.esuberoScadenzaAt) < new Date();
    return { ...r, anniRim, stipendio, penale, scaduta };
  });

  res.render('admin/richieste-taglio', {
    currentUser: req.user,
    richieste:   richiesteWithPenale,
    error:   req.query.error   ? decodeURIComponent(req.query.error)   : null,
    success: req.query.success ? decodeURIComponent(req.query.success) : null,
  });
}

// ── POST /admin/richieste-taglio/:id/approva ────────────────────────────────────
async function approvaRichiesta(req, res) {
  const richiestaId = parseInt(req.params.id, 10);
  const redir = (q) => res.redirect(`/admin/richieste-taglio?${q}`);

  const richiesta = await prisma.richiestaTaglio.findUnique({
    where:   { id: richiestaId },
    include: {
      fantaTeam: { include: { user: { select: { id: true, nickname: true } } } },
      giocatore: { select: { nome: true } },
      trattativa: {
        include: {
          giocatore:          { select: { nome: true } },
          fantaTeamRicevente: { include: { user: { select: { id: true, nickname: true } } } },
        },
      },
    },
  });

  if (!richiesta) return redir('error=' + encodeURIComponent('Richiesta non trovata.'));
  if (richiesta.stato !== 'PENDING') return redir('error=' + encodeURIComponent('La richiesta non è più in attesa.'));

  const tipo = richiesta.tipo || 'IMMEDIATO';

  try {
    let giocatoreNome = richiesta.giocatore.nome;
    let costo = 0;

    if (tipo === 'IMMEDIATO') {
      const result = await eseguiTaglioCore(richiesta.contrattoId, req.user.id);
      giocatoreNome = result.giocatoreNome;
      costo         = result.costo;
    } else if (tipo === 'NON_RINNOVO') {
      // Cancella eventuali PropostaRinnovo PENDING per questo contratto
      await prisma.propostaRinnovo.deleteMany({
        where: { contrattoId: richiesta.contrattoId, status: 'PENDING' },
      }).catch(() => {});
    }
    // FINE_STAGIONE: nessuna esecuzione immediata, solo approvazione

    await prisma.richiestaTaglio.update({
      where: { id: richiestaId },
      data:  { stato: 'APPROVED' },
    });

    const presidente = richiesta.fantaTeam.user;
    const baseUrl    = process.env.FRONTEND_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;

    // Messaggio contestuale per il presidente in base al tipo
    const _msgTipoPresidente = tipo === 'FINE_STAGIONE'
      ? `Il taglio di <strong>${giocatoreNome}</strong> è programmato per il 30 giugno. Lo slot sarà libero dall'inizio della prossima stagione.`
      : tipo === 'NON_RINNOVO'
      ? `Il non-rinnovo per <strong>${giocatoreNome}</strong> è confermato. Il giocatore uscirà dalla rosa a fine contratto e non potrà essere rinnovato.`
      : `${costo > 0 ? `Penale applicata: <strong>${costo.toFixed(2)} M</strong>` : 'Nessuna penale applicata.'}`;

    const _bannerTipoPresidente = tipo === 'FINE_STAGIONE'
      ? `📅 Taglio di ${giocatoreNome} al 30/06 approvato. Slot libero da luglio.`
      : tipo === 'NON_RINNOVO'
      ? `🚫 Non-rinnovo di ${giocatoreNome} approvato. Il rinnovo è bloccato.`
      : `✅ Taglio di ${giocatoreNome} approvato${costo > 0 ? ` (penale: ${costo.toFixed(2)} M)` : ''}.`;

    // Email + banner al presidente (acquirente)
    if (presidente?.id) {
      const linkMercato = `${baseUrl}/mercato/invia-offerta`;
      sendNotifEmail(
        presidente.id,
        `[FantaLega] ✅ ${tipo === 'NON_RINNOVO' ? 'Non-rinnovo' : 'Taglio'} di ${giocatoreNome} approvato`,
        `<p>${_msgTipoPresidente}</p>
         ${richiesta.trattativa
           ? `<p>Il venditore può ora rispondere alla tua offerta per <strong>${richiesta.trattativa.giocatore.nome}</strong>.</p>
              <p><a href=”${baseUrl}/mercato/inbox”>Vai al tuo Inbox mercato</a></p>`
           : `<p><a href=”${linkMercato}”>Vai al mercato</a></p>`
         }`,
        'taglio_approvato'
      ).catch(() => {});

      createNotificaBanner(
        presidente.id,
        `${_bannerTipoPresidente}${richiesta.trattativa ? ' Il venditore può ora rispondere alla tua offerta.' : ''}`,
        richiesta.trattativa ? '/mercato/inbox' : '/mercato/invia-offerta'
      ).catch(() => {});
    }

    // Se collegato a una trattativa, notifica il venditore che può rispondere
    if (richiesta.trattativa) {
      const venditoreUser = richiesta.trattativa.fantaTeamRicevente?.user;
      if (venditoreUser?.id) {
        const linkTrattativa = `${baseUrl}/mercato/inbox?trattativaId=${richiesta.trattativaId}`;
        sendNotifEmail(
          venditoreUser.id,
          `[FantaLega] 📬 Puoi rispondere all'offerta per ${richiesta.trattativa.giocatore.nome}`,
          `<p>L'acquirente ha ottenuto l'approvazione. Ora puoi rispondere alla sua offerta per <strong>${richiesta.trattativa.giocatore.nome}</strong>.</p>
           <p><a href=”${linkTrattativa}”>Vai all'offerta nell'Inbox mercato</a></p>`,
          'taglio_venditore_sblocco'
        ).catch(() => {});
        createNotificaBanner(
          venditoreUser.id,
          `📬 Puoi ora rispondere all'offerta per ${richiesta.trattativa.giocatore.nome}.`,
          `/mercato/inbox?trattativaId=${richiesta.trattativaId}`
        ).catch(() => {});
      }
    }

    // WhatsApp gruppo
    const _waMsg = tipo === 'FINE_STAGIONE'
      ? `📅 Un taglio a fine stagione è stato approvato dall'admin. Slot libero da luglio! 🛒`
      : tipo === 'NON_RINNOVO'
      ? `🚫 Un non-rinnovo è stato approvato dall'admin. Il giocatore lascerà la rosa a fine stagione. 🛒`
      : `🔪 Un taglio è stato approvato dall'admin! Uno slot si è liberato... il mercato può proseguire! 🛒`;
    require('../services/whatsapp.service').sendToGroup(_waMsg, 'offerta_mercato').catch(() => {});

    const _successMsg = tipo === 'IMMEDIATO'
      ? `Taglio di ${giocatoreNome} approvato ed eseguito.${costo > 0 ? ` Penale: ${costo.toFixed(2)} M.` : ''}`
      : tipo === 'FINE_STAGIONE'
      ? `Taglio di ${giocatoreNome} al 30 giugno approvato.`
      : `Non-rinnovo di ${giocatoreNome} approvato.`;
    return redir('success=' + encodeURIComponent(_successMsg));
  } catch (err) {
    console.error('approvaRichiestaTaglio error:', err.message);
    return redir('error=' + encodeURIComponent('Errore durante l\'approvazione: ' + err.message));
  }
}

// -- POST /admin/richieste-taglio/:id/rifiuta --
async function rifiutaRichiesta(req, res) {
  const richiestaId = parseInt(req.params.id, 10);
  const nota        = (req.body.nota || '').trim() || null;
  const redir = (q) => res.redirect(`/admin/richieste-taglio?${q}`);

  const richiesta = await prisma.richiestaTaglio.findUnique({
    where:   { id: richiestaId },
    include: {
      fantaTeam: { include: { user: { select: { id: true } } } },
      giocatore: { select: { nome: true } },
      trattativa: {
        include: {
          giocatore:          { select: { nome: true } },
          fantaTeamRicevente: { include: { user: { select: { id: true, nickname: true } } } },
        },
      },
    },
  });

  if (!richiesta) return redir('error=' + encodeURIComponent('Richiesta non trovata.'));
  if (richiesta.stato !== 'PENDING') return redir('error=' + encodeURIComponent('La richiesta non è più in attesa.'));

  await prisma.richiestaTaglio.update({
    where: { id: richiestaId },
    data:  { stato: 'REJECTED', nota },
  });

  // Se collegato a una trattativa, annullala
  if (richiesta.trattativaId) {
    await prisma.trattativaMercato.update({
      where: { id: richiesta.trattativaId },
      data:  { stato: 'REJECTED', motivoRifiuto: `Taglio rifiutato dall'admin${nota ? ': ' + nota : ''}` },
    }).catch(() => {});
  }

  const presidente = richiesta.fantaTeam.user;
  const baseUrl    = process.env.FRONTEND_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;

  // Email + banner al presidente (acquirente)
  if (presidente?.id) {
    sendNotifEmail(
      presidente.id,
      `[FantaLega] ❌ Richiesta di taglio rifiutata`,
      `<p>La tua richiesta di taglio per <strong>${richiesta.giocatore.nome}</strong> è stata <strong>rifiutata</strong> dall'admin.</p>
       ${nota ? `<p>Motivazione: ${nota}</p>` : ''}
       ${richiesta.trattativa ? `<p>Di conseguenza, l'offerta per <strong>${richiesta.trattativa.giocatore.nome}</strong> è stata annullata.</p>` : ''}`,
      'taglio_rifiutato'
    ).catch(() => {});

    createNotificaBanner(
      presidente.id,
      `Taglio di ${richiesta.giocatore.nome} rifiutato.${richiesta.trattativa ? ` L'offerta per ${richiesta.trattativa.giocatore.nome} e annullata.` : ''}${nota ? ` Motivo: ${nota}` : ''}`,
      '/fanta/esuberi'
    ).catch(() => {});
  }

  // Se c'era una trattativa, notifica anche il venditore che l'offerta e annullata
  if (richiesta.trattativa) {
    const venditoreUser = richiesta.trattativa.fantaTeamRicevente?.user;
    if (venditoreUser?.id) {
      sendNotifEmail(
        venditoreUser.id,
        `[FantaLega] Offerta per ${richiesta.trattativa.giocatore.nome} annullata`,
        `<p>L'offerta per <strong>${richiesta.trattativa.giocatore.nome}</strong> è stata annullata perché il taglio dichiarato dall'acquirente è stato rifiutato dall'admin.</p>`,
        'taglio_trattativa_annullata'
      ).catch(() => {});
    }
  }

  return redir('success=' + encodeURIComponent(`Richiesta di taglio per ${richiesta.giocatore.nome} rifiutata.`));
}
module.exports = { showEsuberi, creaEsuberoRichieste, creaRichiesta, listAdmin, approvaRichiesta, rifiutaRichiesta };
