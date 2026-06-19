// src/controllers/offerta-asta.controller.js
'use strict';

const prisma = require('../lib/prisma');
const { isOfferWindowOpen, getAuctionDayForOffers } = require('../utils/nomination');
const parametriService = require('../services/parametri.service');

// ── POST /api/offerte-asta ────────────────────────────────────────────────────
async function createOfferta(req, res) {
  const { giocatoreId, importo } = req.body;
  const userId    = req.user.id;
  const fantaTeam = req.user.fantaTeam;

  const { astaGiorno, oraChiusura } = await parametriService.getCalendarioNomination();

  if (!isOfferWindowOpen(new Date(), astaGiorno, oraChiusura)) {
    return res.status(409).json({
      error:   'OFFER_WINDOW_CLOSED',
      message: 'La fase offerte non è attiva. Apre lunedì dopo le 23:00.',
    });
  }

  const gId = parseInt(giocatoreId, 10);
  if (!giocatoreId || isNaN(gId)) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'giocatoreId non valido.' });
  }

  const importoNum = parseFloat(importo);
  if (isNaN(importoNum) || importoNum <= 0) {
    return res.status(400).json({ error: 'INVALID_IMPORTO', message: 'Importo non valido (deve essere > 0).' });
  }

  if (!fantaTeam) {
    return res.status(403).json({ error: 'NO_TEAM', message: 'Nessun fanta-team associato al tuo account.' });
  }

  const auctionDate = getAuctionDayForOffers(new Date(), astaGiorno, oraChiusura);

  try {
    // Verify the player was actually nominated for this auction
    const nomination = await prisma.nomination.findFirst({
      where: { giocatoreId: gId, auctionDate },
    });
    if (!nomination) {
      return res.status(409).json({
        error:   'NOT_NOMINATED',
        message: 'Questo giocatore non è stato nominato per questa asta.',
      });
    }

    // Budget check
    const sf = await prisma.situazioneFinanziaria.findFirst({
      where:   { fantaTeamId: fantaTeam.id },
      orderBy: { updatedAt: 'desc' },
    });
    if (!sf) {
      return res.status(400).json({ error: 'NO_SF', message: 'Situazione finanziaria non disponibile.' });
    }
    if (importoNum > Number(sf.crediti)) {
      return res.status(409).json({
        error:   'INSUFFICIENT_CREDITS',
        message: `Crediti insufficienti: hai ${Number(sf.crediti).toFixed(2)} M disponibili.`,
      });
    }

    // Upsert: one offer per player per user per auction (can be updated while window is open)
    const offerta = await prisma.offertaAsta.upsert({
      where: {
        giocatoreId_userId_auctionDate: { giocatoreId: gId, userId, auctionDate },
      },
      create: {
        giocatoreId: gId,
        userId,
        fantaTeamId: fantaTeam.id,
        importo:     importoNum,
        auctionDate,
      },
      update: {
        importo:   importoNum,
        updatedAt: new Date(),
      },
      include: { giocatore: { select: { nome: true } } },
    });

    return res.status(200).json({ ok: true, offerta });

  } catch (err) {
    console.error('createOfferta error:', err.message);
    return res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
}

module.exports = { createOfferta };
