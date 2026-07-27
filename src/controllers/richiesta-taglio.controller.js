// src/controllers/richiesta-taglio.controller.js
'use strict';

const prisma = require('../lib/prisma');
const { _eseguiTaglioCore } = require('./contratti.controller');
const { sendNotifEmail } = require('../services/email.service');

// ── POST /fanta/richiesta-taglio ─────────────────────────────────────────────
// Il presidente invia una richiesta di taglio quando la rosa è al limite (32/32).
async function creaRichiesta(req, res) {
  const myTeam = req.user.fantaTeam;
  if (!myTeam) return res.status(403).json({ ok: false, error: 'Nessun FantaTeam associato.' });

  const contrattoId = parseInt(req.body.contrattoId, 10);
  if (isNaN(contrattoId)) {
    return res.status(400).json({ ok: false, error: 'contrattoId non valido.' });
  }

  // Verifica che il contratto appartenga al team del presidente e sia Acquisto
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

  // Controlla se esiste già una richiesta PENDING per questo contratto
  const esistente = await prisma.richiestaTaglio.findFirst({
    where: { contrattoId, stato: 'PENDING' },
  });
  if (esistente) {
    return res.status(400).json({ ok: false, error: 'Esiste già una richiesta di taglio pendente per questo giocatore.' });
  }

  // Crea la richiesta
  const richiesta = await prisma.richiestaTaglio.create({
    data: {
      contrattoId,
      fantaTeamId: myTeam.id,
      giocatoreId: contratto.giocatoreId,
    },
  });

  // Notifica tutti gli admin
  const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true } });
  for (const admin of admins) {
    sendNotifEmail(
      admin.id,
      `[FantaLega] ✂ Richiesta di taglio da ${req.user.nickname || req.user.email}`,
      `<p>Il presidente <strong>${req.user.nickname || req.user.email}</strong> (team <strong>${myTeam.nome}</strong>)
       ha richiesto il taglio di <strong>${contratto.giocatore.nome}</strong>
       [${contratto.giocatore.ruolo}] perché la rosa è al limite massimo (32/32).</p>
       <p><a href="${process.env.FRONTEND_BASE_URL || 'http://localhost:3000'}/admin/richieste-taglio">
       Vai alle richieste di taglio</a></p>`
    ).catch(() => {});
  }

  return res.status(201).json({ ok: true, richiestaId: richiesta.id, giocatoreNome: contratto.giocatore.nome });
}

// ── GET /admin/richieste-taglio ──────────────────────────────────────────────
async function listAdmin(req, res) {
  const richieste = await prisma.richiestaTaglio.findMany({
    orderBy: { createdAt: 'desc' },
    include: {
      giocatore: { select: { nome: true, ruolo: true } },
      fantaTeam: { select: { nome: true, user: { select: { nickname: true, email: true } } } },
      contratto: { select: { importoOperazione: true, dataFine: true, durataContratto: true } },
    },
  });

  const { getRemainingContractYears } = require('../utils/contractUtils');
  const richiesteWithPenale = richieste.map(r => {
    const anniRim   = getRemainingContractYears(r.contratto?.dataFine) ?? r.contratto?.durataContratto ?? 0;
    const stipendio = r.contratto?.importoOperazione ? Number(r.contratto.importoOperazione) : 0;
    const penale    = anniRim > 1 ? Math.round((anniRim - 1) * stipendio * 100) / 100 : 0;
    return { ...r, anniRim, stipendio, penale };
  });

  res.render('admin/richieste-taglio', {
    currentUser: req.user,
    richieste:   richiesteWithPenale,
    error:   req.query.error   ? decodeURIComponent(req.query.error)   : null,
    success: req.query.success ? decodeURIComponent(req.query.success) : null,
  });
}

// ── POST /admin/richieste-taglio/:id/approva ─────────────────────────────────
async function approvaRichiesta(req, res) {
  const richiestaId = parseInt(req.params.id, 10);
  const redir = (q) => res.redirect(`/admin/richieste-taglio?${q}`);

  const richiesta = await prisma.richiestaTaglio.findUnique({
    where:   { id: richiestaId },
    include: { fantaTeam: { include: { user: { select: { id: true, nickname: true } } } }, giocatore: { select: { nome: true } } },
  });

  if (!richiesta) return redir('error=' + encodeURIComponent('Richiesta non trovata.'));
  if (richiesta.stato !== 'PENDING') return redir('error=' + encodeURIComponent('La richiesta non è più in attesa.'));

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
        `[FantaLega] ✅ Richiesta di taglio approvata`,
        `<p>La tua richiesta di taglio per <strong>${giocatoreNome}</strong> è stata <strong>approvata</strong>.</p>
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

// ── POST /admin/richieste-taglio/:id/rifiuta ─────────────────────────────────
async function rifiutaRichiesta(req, res) {
  const richiestaId = parseInt(req.params.id, 10);
  const nota        = (req.body.nota || '').trim() || null;
  const redir = (q) => res.redirect(`/admin/richieste-taglio?${q}`);

  const richiesta = await prisma.richiestaTaglio.findUnique({
    where:   { id: richiestaId },
    include: { fantaTeam: { include: { user: { select: { id: true } } } }, giocatore: { select: { nome: true } } },
  });

  if (!richiesta) return redir('error=' + encodeURIComponent('Richiesta non trovata.'));
  if (richiesta.stato !== 'PENDING') return redir('error=' + encodeURIComponent('La richiesta non è più in attesa.'));

  await prisma.richiestaTaglio.update({
    where: { id: richiestaId },
    data:  { stato: 'REJECTED', nota },
  });

  const presidente = richiesta.fantaTeam.user;
  if (presidente?.id) {
    sendNotifEmail(
      presidente.id,
      `[FantaLega] ❌ Richiesta di taglio rifiutata`,
      `<p>La tua richiesta di taglio per <strong>${richiesta.giocatore.nome}</strong> è stata <strong>rifiutata</strong> dall'admin.</p>
       ${nota ? `<p>Motivazione: ${nota}</p>` : ''}`
    ).catch(() => {});
  }

  return redir('success=' + encodeURIComponent(`Richiesta di taglio per ${richiesta.giocatore.nome} rifiutata.`));
}

module.exports = { creaRichiesta, listAdmin, approvaRichiesta, rifiutaRichiesta };
