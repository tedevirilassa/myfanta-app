// src/controllers/nomination.controller.js
'use strict';

const prisma = require('../lib/prisma');
const {
  getNextAstaDay, getNextMonday,
  isNominationWindowOpen, isOfferWindowOpen, getAuctionDayForOffers,
} = require('../utils/nomination');
const parametriService = require('../services/parametri.service');

// ── POST /api/nominations ─────────────────────────────────────────────────────
async function createNomination(req, res) {
  const { giocatoreId } = req.body;
  const userId    = req.user.id;
  const fantaTeam = req.user.fantaTeam;

  if (!giocatoreId || isNaN(parseInt(giocatoreId, 10))) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'giocatoreId non valido.' });
  }

  const { astaGiorno, oraChiusura, maxPerAsta } = await parametriService.getCalendarioNomination();

  if (!isNominationWindowOpen(new Date(), astaGiorno, oraChiusura)) {
    return res.status(409).json({
      error:   'WINDOW_CLOSED',
      message: 'Le nomination sono chiuse. La finestra è aperta dal mercoledì al lunedì (entro le 23:00).',
    });
  }

  if (!fantaTeam) {
    return res.status(403).json({
      error:   'NO_TEAM',
      message: 'Nessun fanta-team associato al tuo account.',
    });
  }

  const gId         = parseInt(giocatoreId, 10);
  const auctionDate = getNextAstaDay(new Date(), astaGiorno);

  try {
    let nomination;

    await prisma.$transaction(async (tx) => {
      // 1. Lock player row with SELECT FOR UPDATE to prevent concurrent nominations
      const players = await tx.$queryRaw`
        SELECT id, availability, valore, active FROM giocatori WHERE id = ${gId} FOR UPDATE
      `;
      const player = players[0];

      if (!player) {
        throw Object.assign(new Error('Giocatore non trovato.'), { status: 404, code: 'NOT_FOUND' });
      }
      if (!player.active) {
        throw Object.assign(new Error('PLAYER_NOT_ACTIVE'), { status: 409, code: 'PLAYER_NOT_ACTIVE' });
      }
      if (player.availability !== 'available') {
        throw Object.assign(new Error('PLAYER_ALREADY_NOMINATED'), { status: 409, code: 'PLAYER_ALREADY_NOMINATED' });
      }

      // 2. Check player has no active fanta contract (not already owned by a team)
      const activeContratto = await tx.contratto.findFirst({
        where: { giocatoreId: gId, valido: true },
      });
      if (activeContratto) {
        throw Object.assign(new Error('PLAYER_ALREADY_CONTRACTED'), { status: 409, code: 'PLAYER_ALREADY_CONTRACTED' });
      }

      // 3. Check user's nomination count for this auction (max, only PENDING)
      const existingCount = await tx.nomination.count({
        where: { userId, auctionDate, status: 'PENDING' },
      });
      if (existingCount >= maxPerAsta) {
        throw Object.assign(new Error('MAX_NOMINATIONS_REACHED'), { status: 409, code: 'MAX_NOMINATIONS_REACHED' });
      }

      // 4. Budget check: valore_giocatore must not exceed user's available credits
      const sf = await tx.situazioneFinanziaria.findFirst({
        where:   { fantaTeamId: fantaTeam.id },
        orderBy: { updatedAt: 'desc' },
      });
      if (!sf) {
        throw Object.assign(new Error('Situazione finanziaria non trovata.'), { status: 400, code: 'NO_SF' });
      }
      const crediti = Number(sf.crediti);
      const valore  = player.valore !== null ? Number(player.valore) : 0;
      if (valore > crediti) {
        throw Object.assign(new Error('INSUFFICIENT_CREDITS'), { status: 409, code: 'INSUFFICIENT_CREDITS' });
      }

      // 5. Create nomination record
      nomination = await tx.nomination.create({
        data: { giocatoreId: gId, userId, auctionDate, status: 'PENDING' },
        include: { giocatore: { select: { nome: true, ruolo: true } } },
      });

      // 6. Set player availability to 'nominated' (irrevocable within this auction)
      await tx.giocatore.update({
        where: { id: gId },
        data:  { availability: 'nominated' },
      });
    }, { timeout: 10000 });

    return res.status(201).json({ ok: true, nomination });

  } catch (err) {
    const code   = err.code || err.message;
    const status = err.status || 500;
    const MESSAGES = {
      PLAYER_ALREADY_NOMINATED:   'Questo giocatore è già stato nominato da un altro presidente.',
      PLAYER_ALREADY_CONTRACTED:  'Questo giocatore è già sotto contratto con un fanta-team e non può essere nominato.',
      MAX_NOMINATIONS_REACHED:  `Hai già raggiunto il limite di ${maxPerAsta} nomination per questa asta.`,
      INSUFFICIENT_CREDITS:     'Crediti insufficienti per nominare questo giocatore.',
      PLAYER_NOT_ACTIVE:        'Questo giocatore non è attivo.',
      NOT_FOUND:                'Giocatore non trovato.',
      NO_SF:                    'Situazione finanziaria non disponibile.',
    };
    return res.status(status).json({
      error:   code,
      message: MESSAGES[code] || err.message,
    });
  }
}

// ── GET /fanta/nominations ────────────────────────────────────────────────────
async function showMieNominations(req, res) {
  try {
    // All nominations (public view), most recent first
    const nominations = await prisma.nomination.findMany({
      include: {
        giocatore: { select: { nome: true, ruolo: true, squadra: true, valore: true } },
        user:      { select: { nickname: true, email: true, fantaTeam: { select: { nome: true } } } },
      },
      orderBy: [{ auctionDate: 'desc' }, { createdAt: 'asc' }],
    });
    const { astaGiorno, oraChiusura } = await parametriService.getCalendarioNomination();
    const nextMonday  = getNextAstaDay(new Date(), astaGiorno);
    const windowOpen  = isNominationWindowOpen(new Date(), astaGiorno, oraChiusura);
    const isOfferOpen = isOfferWindowOpen(new Date(), astaGiorno, oraChiusura);

    // Current user's nominations for the next auction (for sidebar) — only PENDING
    const nextKey = nextMonday.toISOString().split('T')[0];
    const mieNominations = nominations.filter(n => {
      const k = (n.auctionDate instanceof Date ? n.auctionDate : new Date(n.auctionDate))
        .toISOString().split('T')[0];
      return k === nextKey && n.userId === req.user.id && n.status === 'PENDING';
    });

    // Offer-phase data (only loaded when offer window is open)
    let nominationsForOffers = [];
    let offerte              = [];
    let auctionForOffers     = null;

    if (isOfferOpen) {
      auctionForOffers     = getAuctionDayForOffers(new Date(), astaGiorno, oraChiusura);
      nominationsForOffers = await prisma.nomination.findMany({
        where:   { auctionDate: auctionForOffers },
        include: {
          giocatore: { select: { nome: true, ruolo: true, squadra: true, valore: true } },
          user:      { select: { nickname: true, email: true, fantaTeam: { select: { nome: true } } } },
        },
        orderBy: { createdAt: 'asc' },
      });
      offerte = await prisma.offertaAsta.findMany({
        where:   { auctionDate: auctionForOffers },
        include: {
          user:     { select: { nickname: true, email: true, fantaTeam: { select: { nome: true } } } },
        },
        orderBy: { importo: 'desc' },
      });
    }

    res.render('fanta/nominations', {
      currentUser: req.user,
      nominations,
      nextMonday,
      windowOpen,
      mieNominations,
      isOfferOpen,
      nominationsForOffers,
      offerte,
      auctionForOffers,
      error: null,
    });
  } catch (err) {
    res.render('fanta/nominations', {
      currentUser:         req.user,
      nominations:         [],
      nextMonday:          getNextAstaDay(new Date(), 1),
      windowOpen:          false,
      mieNominations:      [],
      isOfferOpen:         false,
      nominationsForOffers:[],
      offerte:             [],
      auctionForOffers:    null,
      error:               err.message,
    });
  }
}

module.exports = { createNomination, showMieNominations };

// ── POST /api/nominations/:id/annulla  (ADMIN only) ──────────────────────────
async function annullaNomination(req, res) {
  if (req.user.role !== 'ADMIN') {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Solo gli amministratori possono annullare nomination.' });
  }

  const nomId = parseInt(req.params.id, 10);
  if (isNaN(nomId)) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'ID nomination non valido.' });
  }

  try {
    await prisma.$transaction(async (tx) => {
      const nomination = await tx.nomination.findUnique({ where: { id: nomId } });
      if (!nomination) {
        throw Object.assign(new Error('Nomination non trovata.'), { status: 404, code: 'NOT_FOUND' });
      }
      if (nomination.status === 'CANCELLED') {
        throw Object.assign(new Error('Nomination già annullata.'), { status: 409, code: 'ALREADY_CANCELLED' });
      }

      // Set nomination to CANCELLED
      await tx.nomination.update({
        where: { id: nomId },
        data:  { status: 'CANCELLED' },
      });

      // Reset player availability so they can be nominated again
      await tx.giocatore.update({
        where: { id: nomination.giocatoreId },
        data:  { availability: 'available' },
      });
    }, { timeout: 10000 });

    return res.json({ ok: true });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({ error: err.code || 'ERROR', message: err.message });
  }
}

module.exports = { createNomination, showMieNominations, annullaNomination };
