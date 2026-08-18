// src/controllers/offerta-asta.controller.js
'use strict';

const prisma = require('../lib/prisma');
const { logAction } = require('../services/log.service');
const { createNotificaBanner } = require('../services/notifiche.service');
const { isOfferWindowOpen, getAuctionDayForOffers } = require('../utils/nomination');
const parametriService = require('../services/parametri.service');

// ── POST /api/offerte-asta ────────────────────────────────────────────────────
async function createOfferta(req, res) {
  const { giocatoreId, encryptedPayload, priorita } = req.body;
  const userId    = req.user.id;
  const fantaTeam = req.user.fantaTeam;

  const { astaGiorno, oraChiusura, dateOverride } = await parametriService.getCalendarioNomination();

  if (!isOfferWindowOpen(new Date(), astaGiorno, oraChiusura, dateOverride)) {
    return res.status(409).json({
      error:   'OFFER_WINDOW_CLOSED',
      message: 'La fase offerte non è attiva in questo momento.',
    });
  }

  const gId = parseInt(giocatoreId, 10);
  if (!giocatoreId || isNaN(gId)) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'giocatoreId non valido.' });
  }

  if (!encryptedPayload || typeof encryptedPayload !== 'string' || !encryptedPayload.trim()) {
    return res.status(400).json({ error: 'MISSING_PAYLOAD', message: 'Stringa cifrata mancante. Genera prima la stringa AES.' });
  }

  if (!fantaTeam) {
    return res.status(403).json({ error: 'NO_TEAM', message: 'Nessun fanta-team associato al tuo account.' });
  }

  const auctionDate = getAuctionDayForOffers(new Date(), astaGiorno, oraChiusura, dateOverride);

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

    // Verifica che il presidente non abbia già offerto in questa asta (blocco totale dopo invio)
    const anyExisting = await prisma.offertaAsta.findFirst({
      where: { userId, auctionDate },
    });
    if (anyExisting) {
      return res.status(409).json({
        error:   'ALREADY_OFFERED',
        message: 'Hai già inviato le tue offerte per questa asta. Non è possibile modificarle.',
      });
    }

    const priNum = (priorita !== undefined && priorita !== null && priorita !== '') ? parseInt(priorita, 10) : null;
    const offerta = await prisma.offertaAsta.create({
      data: {
        giocatoreId:      gId,
        userId,
        fantaTeamId:      fantaTeam.id,
        importo:          null,
        encryptedPayload: encryptedPayload.trim(),
        priorita:         isNaN(priNum) ? null : priNum,
        auctionDate,
      },
    });

    await logAction({
      azione:    'CREATE',
      entita:    'offerta_asta',
      entitaId:  offerta.id,
      adminId:   userId,
      dettaglio: {
        fantaTeam:        fantaTeam.nome,
        fantaTeamId:      fantaTeam.id,
        auctionDate,
        encryptedPayload: encryptedPayload.trim(),
      },
    });

    // Notifica banner + email a tutti gli altri presidenti (fire-and-forget)
    try {
      const { sendNotifEmailToMany } = require('../services/email.service');
      const nomTag = req.user.nickname || req.user.email.split('@')[0];
      const altriPresidenti = await prisma.user.findMany({
        where:  { isActive: true, id: { not: userId }, fantaTeam: { isNot: null } },
        select: { id: true },
      });
      const altreOfferte = await prisma.offertaAsta.count({ where: { userId, auctionDate, id: { not: offerta.id } } });
      if (altreOfferte === 0) {
        await Promise.all(altriPresidenti.map(u =>
          createNotificaBanner(u.id, `${nomTag} ha offerto`, '/fanta/lista-giocatori')
        ));
        sendNotifEmailToMany(
          altriPresidenti.map(u => u.id),
          `📬 ${nomTag} ha inviato le sue offerte per l'asta`,
          `<p><strong>${nomTag}</strong> (${fantaTeam.nome}) ha appena inviato le sue offerte per l'asta di questa settimana.</p>
           <p>Vai alla <a href="/fanta/nominations">pagina nomination</a> per controllare chi ha già offerto.</p>`
        );
        // WhatsApp al gruppo
        const whatsapp = require('../services/whatsapp.service');
        whatsapp.sendToGroup(`� BUSTA RICEVUTA!\n*${nomTag}* (${fantaTeam.nome}) ha consegnato le proprie offerte sigillate. Le buste si accumulano... 🕵️`, 'fine_offerte').catch(() => {});
      }
    } catch { /* fire-and-forget */ }

    return res.status(200).json({ ok: true, offerta });

  } catch (err) {
    console.error('createOfferta error:', err.message);
    return res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
}

// ── DELETE /api/offerte-asta/:id/singola  (ADMIN only) ──────────────────────
// Elimina solo la singola riga OffertaAsta indicata da :id.
// Usato dall'admin nella fase reveal per rimuovere una specifica offerta rivelata
// senza cancellare le altre offerte dello stesso presidente per l'asta.
async function deleteOffertaSingola(req, res) {
  if (req.user.role !== 'ADMIN') {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Solo gli amministratori possono rimuovere offerte.' });
  }

  const offertaId = parseInt(req.params.id, 10);
  if (isNaN(offertaId)) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'ID offerta non valido.' });
  }

  try {
    const offerta = await prisma.offertaAsta.findUnique({
      where:   { id: offertaId },
      include: {
        user:      { include: { fantaTeam: { select: { nome: true } } } },
        giocatore: { select: { nome: true } },
      },
    });
    if (!offerta) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Offerta non trovata.' });
    }

    await prisma.offertaAsta.delete({ where: { id: offertaId } });

    await logAction({
      azione:    'DELETE',
      entita:    'offerta_asta',
      entitaId:  offertaId,
      adminId:   req.user.id,
      dettaglio: {
        motivo:      'singola offerta eliminata da admin',
        giocatore:   offerta.giocatore?.nome || null,
        fantaTeam:   offerta.user?.fantaTeam?.nome || null,
        userId:      offerta.userId,
        auctionDate: offerta.auctionDate,
      },
    });

    return res.json({ ok: true });
  } catch (err) {
    console.error('deleteOffertaSingola error:', err.message);
    return res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
}

// ── POST /api/offerte-asta/batch ──────────────────────────────────────────────
// Invia tutte le offerte in un'unica transazione atomica.
// Formato body: { offerte: [{giocatoreId, encryptedPayload, priorita}] }
// Dopo l'invio nessun'altra offerta è possibile per questa asta.
async function createOffertaBatch(req, res) {
  const { offerte } = req.body;
  const userId    = req.user.id;
  const fantaTeam = req.user.fantaTeam;

  if (!Array.isArray(offerte) || offerte.length === 0) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Nessuna offerta da inviare.' });
  }

  const { astaGiorno, oraChiusura, dateOverride } = await parametriService.getCalendarioNomination();
  if (!isOfferWindowOpen(new Date(), astaGiorno, oraChiusura, dateOverride)) {
    return res.status(409).json({ error: 'OFFER_WINDOW_CLOSED', message: 'La fase offerte non è attiva.' });
  }
  if (!fantaTeam) {
    return res.status(403).json({ error: 'NO_TEAM', message: 'Nessun fanta-team associato.' });
  }

  const auctionDate = getAuctionDayForOffers(new Date(), astaGiorno, oraChiusura, dateOverride);

  // Blocco totale: se esiste già almeno un'offerta di questo utente → rifiuta
  const existing = await prisma.offertaAsta.findFirst({ where: { userId, auctionDate } });
  if (existing) {
    return res.status(409).json({
      error:   'ALREADY_OFFERED',
      message: 'Hai già inviato le tue offerte per questa asta. Non è possibile modificarle.',
    });
  }

  // Valida che tutti i giocatori siano effettivamente nominati
  const gIds = offerte.map(o => parseInt(o.giocatoreId, 10)).filter(n => !isNaN(n));
  if (gIds.length !== offerte.length) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'giocatoreId non valido in una delle offerte.' });
  }

  const nominations = await prisma.nomination.findMany({
    where: { giocatoreId: { in: gIds }, auctionDate },
    select: { giocatoreId: true },
  });
  const nominatedIds = new Set(nominations.map(n => n.giocatoreId));
  const notNominated = gIds.filter(id => !nominatedIds.has(id));
  if (notNominated.length > 0) {
    return res.status(409).json({
      error:   'NOT_NOMINATED',
      message: `Giocatori non nominati per questa asta: ID ${notNominated.join(', ')}`,
    });
  }

  // Salva tutte le offerte in transazione
  try {
    const created = await prisma.$transaction(
      offerte.map(o => {
        const priNum = (o.priorita !== undefined && o.priorita !== null && o.priorita !== '') ? parseInt(o.priorita, 10) : null;
        return prisma.offertaAsta.create({
          data: {
            giocatoreId:      parseInt(o.giocatoreId, 10),
            userId,
            fantaTeamId:      fantaTeam.id,
            importo:          null,
            encryptedPayload: String(o.encryptedPayload).trim(),
            priorita:         isNaN(priNum) ? null : priNum,
            auctionDate,
          },
        });
      })
    );

    await logAction({
      azione:    'CREATE',
      entita:    'offerte_asta_batch',
      entitaId:  null,
      adminId:   userId,
      dettaglio: { count: created.length, giocatoreIds: gIds, auctionDate },
    });

    // Notifica banner a tutti gli altri presidenti (fire-and-forget)
    try {
      const nomTag = req.user.nickname || req.user.email.split('@')[0];
      const altriPresidenti = await prisma.user.findMany({
        where:  { isActive: true, id: { not: userId }, fantaTeam: { isNot: null } },
        select: { id: true },
      });
      await Promise.all(altriPresidenti.map(u =>
        createNotificaBanner(u.id, `${nomTag} ha offerto`, '/fanta/lista-giocatori')
      ));
    } catch { /* fire-and-forget */ }

    return res.json({ ok: true, count: created.length });
  } catch (err) {
    console.error('createOffertaBatch error:', err.message);
    return res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
}

module.exports = { createOfferta, createOffertaBatch, deleteOfferta, deleteOffertaSingola, rivellaOfferte };

// ── DELETE /api/offerte-asta/:id  (ADMIN only) ────────────────────────────────
async function deleteOfferta(req, res) {
  if (req.user.role !== 'ADMIN') {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Solo gli amministratori possono annullare offerte.' });
  }

  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'ID offerta non valido.' });
  }

  try {
    const offerta = await prisma.offertaAsta.findUnique({
      where: { id },
      include: {
        giocatore: { select: { nome: true } },
        user:      { select: { nickname: true, email: true, fantaTeam: { select: { nome: true } } } },
      },
    });
    if (!offerta) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Offerta non trovata.' });
    }

    // La stringa AES è unica per presidente/asta → elimina TUTTE le offerte
    // dello stesso userId per quell'auctionDate (non solo la singola riga)
    const { count } = await prisma.offertaAsta.deleteMany({
      where: { userId: offerta.userId, auctionDate: offerta.auctionDate },
    });

    await logAction({
      azione:    'DELETE',
      entita:    'offerta_asta',
      entitaId:  offerta.userId,
      adminId:   req.user.id,
      dettaglio: {
        motivo:      'annullata da admin',
        righeEliminate: count,
        fantaTeam:   offerta.user?.fantaTeam?.nome || null,
        userId:      offerta.userId,
        auctionDate: offerta.auctionDate,
      },
    });

    return res.json({ ok: true, righeEliminate: count });
  } catch (err) {
    console.error('deleteOfferta error:', err.message);
    return res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
}

// ── POST /api/offerte-asta/rivela ─────────────────────────────────────────────
// Il client decifra AES lato-browser e invia gli importi in chiaro.
async function rivellaOfferte(req, res) {
  const userId = req.user.id;
  const { auctionDate, offers } = req.body;

  if (!auctionDate || !Array.isArray(offers) || offers.length === 0) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Dati mancanti.' });
  }
  const aDate = new Date(auctionDate);
  if (isNaN(aDate.getTime())) {
    return res.status(400).json({ error: 'INVALID_DATE', message: 'Data asta non valida.' });
  }

  try {
    const myOffers = await prisma.offertaAsta.findMany({
      where: { userId, auctionDate: aDate, revealed: false },
    });
    if (myOffers.length === 0) {
      return res.status(404).json({ error: 'NO_OFFERS', message: 'Nessuna offerta da rivelare per questa asta.' });
    }

    const validOffers = offers.filter(o => {
      const gId     = parseInt(o.giocatoreId, 10);
      const importo = parseFloat(o.importo);
      return !isNaN(gId) && !isNaN(importo) && importo > 0;
    });

    if (validOffers.length === 0) {
      return res.status(400).json({ error: 'NO_VALID_OFFERS', message: 'Nessuna offerta valida nel payload.' });
    }

    await prisma.$transaction(
      validOffers.map(o =>
        prisma.offertaAsta.updateMany({
          where: { userId, auctionDate: aDate, giocatoreId: parseInt(o.giocatoreId, 10) },
          data:  { importo: parseFloat(o.importo), revealed: true },
        })
      )
    );

    await logAction({
      azione:    'RIVELA',
      entita:    'offerta_asta',
      entitaId:  userId,
      adminId:   userId,
      dettaglio: { auctionDate: aDate, count: validOffers.length },
    });

    return res.json({ ok: true, count: validOffers.length });
  } catch (err) {
    console.error('rivellaOfferte error:', err.message);
    return res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
}
