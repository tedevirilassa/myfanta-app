// src/controllers/richiesta-taglio.controller.js
'use strict';

const prisma = require('../lib/prisma');
const { _eseguiTaglioCore } = require('./contratti.controller');
const { sendNotifEmail } = require('../services/email.service');
const { getRemainingContractYears } = require('../utils/contractUtils');
const parametriService = require('../services/parametri.service');

const ESUBERO_DEADLINE_GIORNI = 7;

// â”€â”€ Helper: calcola penale per un contratto â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function _calcolaPenale(contratto) {
  const anniRim   = getRemainingContractYears(contratto.dataFine) ?? contratto.durataContratto ?? 0;
  const stipendio = contratto.importoOperazione ? Number(contratto.importoOperazione) : 0;
  return { anniRim, stipendio, penale: anniRim > 1 ? Math.round((anniRim - 1) * stipendio * 100) / 100 : 0 };
}

// â”€â”€ GET /fanta/esuberi â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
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

  const totale   = contratti.length;
  const esubero  = Math.max(0, totale - maxTotale);

  // Richieste giÃ  inviate (PENDING o CONDIZIONALE)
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

  res.render('fanta/esuberi', {
    currentUser: req.user,
    myTeam,
    totale,
    maxTotale,
    esubero,
    lista,
    richiesteAttive,
    error:   req.query.error   ? decodeURIComponent(req.query.error)   : null,
    message: req.query.message ? decodeURIComponent(req.query.message) : null,
  });
}

// â”€â”€ POST /fanta/esuberi â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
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

  const totale   = await prisma.contratto.count({ where: { fantaTeamId: myTeam.id, tipo: 'Acquisto', valido: true } });
  const esubero  = Math.max(0, totale - maxTotale);

  if (ids.length > esubero) {
    return res.redirect('/fanta/esuberi?error=' + encodeURIComponent(`Stai richiedendo ${ids.length} tagli ma l'esubero Ã¨ di ${esubero}.`));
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
    return res.redirect('/fanta/esuberi?error=' + encodeURIComponent('Nessuna nuova richiesta creata (giÃ  esistenti o contratti non validi).'));
  }

  // Notifica admin
  const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true } });
  const nomi   = creati.map(c => `${c.contratto.giocatore.nome} [${c.contratto.giocatore.ruolo}]`).join(', ');
  const link   = `${process.env.FRONTEND_BASE_URL || 'http://localhost:3000'}/admin/richieste-taglio`;
  for (const admin of admins) {
    sendNotifEmail(
      admin.id,
      `[FantaLega] âœ‚ Richiesta esubero da ${req.user.nickname || req.user.email}`,
      `<p>Il presidente <strong>${req.user.nickname || req.user.email}</strong> (team <strong>${myTeam.nome}</strong>)
       ha richiesto il taglio per risolvere un esubero: <strong>${nomi}</strong>.</p>
       <p>âš ï¸ Scadenza: <strong>${scadenza.toLocaleDateString('it-IT')}</strong></p>
       <p><a href="${link}">Vai alle richieste di taglio</a></p>`
    ).catch(() => {});
  }

  return res.redirect('/fanta/esuberi?message=' + encodeURIComponent(`${creati.length} richiesta/e inviata/e all'admin. Scadenza: ${scadenza.toLocaleDateString('it-IT')}.`));
}

// â”€â”€ POST /fanta/richiesta-taglio â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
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
    return res.status(400).json({ ok: false, error: 'Esiste giÃ  una richiesta di taglio pendente per questo giocatore.' });
  }

  const richiesta = await prisma.richiestaTaglio.create({
    data: { contrattoId, fantaTeamId: myTeam.id, giocatoreId: contratto.giocatoreId },
  });

  const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true } });
  for (const admin of admins) {
    sendNotifEmail(
      admin.id,
      `[FantaLega] âœ‚ Richiesta di taglio da ${req.user.nickname || req.user.email}`,
      `<p>Il presidente <strong>${req.user.nickname || req.user.email}</strong> (team <strong>${myTeam.nome}</strong>)
       ha richiesto il taglio di <strong>${contratto.giocatore.nome}</strong>
       [${contratto.giocatore.ruolo}] perchÃ© la rosa Ã¨ al limite massimo.</p>
       <p><a href="${process.env.FRONTEND_BASE_URL || 'http://localhost:3000'}/admin/richieste-taglio">Vai alle richieste di taglio</a></p>`
    ).catch(() => {});
  }

  return res.status(201).json({ ok: true, richiestaId: richiesta.id, giocatoreNome: contratto.giocatore.nome });
}

// â”€â”€ GET /admin/richieste-taglio â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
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

// â”€â”€ POST /admin/richieste-taglio/:id/approva â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
async function approvaRichiesta(req, res) {
  const richiestaId = parseInt(req.params.id, 10);
  const redir = (q) => res.redirect(`/admin/richieste-taglio?${q}`);

  const richiesta = await prisma.richiestaTaglio.findUnique({
    where:   { id: richiestaId },
    include: { fantaTeam: { include: { user: { select: { id: true, nickname: true } } } }, giocatore: { select: { nome: true } } },
  });

  if (!richiesta) return redir('error=' + encodeURIComponent('Richiesta non trovata.'));
  if (richiesta.stato !== 'PENDING') return redir('error=' + encodeURIComponent('La richiesta non Ã¨ piÃ¹ in attesa.'));

  try {
    const { giocatoreNome, costo } = await _eseguiTaglioCore(richiesta.contrattoId, req.user.id);

    await prisma.richiestaTaglio.update({
      where: { id: richiestaId },
      data:  { stato: 'APPROVED' },
    });

    // Notifica al presidente
    const presidente = richiesta.fantaTeam.user;
    if (presidente?.id) {
      sendNotifEmail(
        presidente.id,
        `[FantaLega] âœ… Richiesta di taglio approvata`,
        `<p>La tua richiesta di taglio per <strong>${giocatoreNome}</strong> Ã¨ stata <strong>approvata</strong>.</p>
         ${costo > 0 ? `<p>Penale applicata: <strong>${costo.toFixed(2)} M</strong></p>` : '<p>Nessuna penale applicata.</p>'}
         <p>Ora hai uno slot libero in rosa.</p>`
      ).catch(() => {});
    }

    return redir('success=' + encodeURIComponent(`Taglio di ${giocatoreNome} approvato ed eseguito.${costo > 0 ? ` Penale: ${costo.toFixed(2)} M.` : ''}`));
  } catch (err) {
    console.error('approvaRichiestaTaglio error:', err.message);
    return redir('error=' + encodeURIComponent('Errore durante il taglio: ' + err.message));
  }
}

// â”€â”€ POST /admin/richieste-taglio/:id/rifiuta â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
async function rifiutaRichiesta(req, res) {
  const richiestaId = parseInt(req.params.id, 10);
  const nota        = (req.body.nota || '').trim() || null;
  const redir = (q) => res.redirect(`/admin/richieste-taglio?${q}`);

  const richiesta = await prisma.richiestaTaglio.findUnique({
    where:   { id: richiestaId },
    include: { fantaTeam: { include: { user: { select: { id: true } } } }, giocatore: { select: { nome: true } } },
  });

  if (!richiesta) return redir('error=' + encodeURIComponent('Richiesta non trovata.'));
  if (richiesta.stato !== 'PENDING') return redir('error=' + encodeURIComponent('La richiesta non Ã¨ piÃ¹ in attesa.'));

  await prisma.richiestaTaglio.update({
    where: { id: richiestaId },
    data:  { stato: 'REJECTED', nota },
  });

  const presidente = richiesta.fantaTeam.user;
  if (presidente?.id) {
    sendNotifEmail(
      presidente.id,
      `[FantaLega] âŒ Richiesta di taglio rifiutata`,
      `<p>La tua richiesta di taglio per <strong>${richiesta.giocatore.nome}</strong> Ã¨ stata <strong>rifiutata</strong> dall'admin.</p>
       ${nota ? `<p>Motivazione: ${nota}</p>` : ''}`
    ).catch(() => {});
  }

  return redir('success=' + encodeURIComponent(`Richiesta di taglio per ${richiesta.giocatore.nome} rifiutata.`));
}

module.exports = { showEsuberi, creaEsuberoRichieste, creaRichiesta, listAdmin, approvaRichiesta, rifiutaRichiesta };
