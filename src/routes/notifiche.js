'use strict';
// src/routes/notifiche.js

const express = require('express');
const router  = express.Router();
const prisma  = require('../lib/prisma');
const { requireAuth } = require('../middleware/auth.middleware');

// Chiavi di notifiche dinamiche che supportano lo snooze di 7 giorni.
// La chiave corrisponde al `key` restituito da getNotifiche e al nome del
// parametro salvato come `notif_<chiave>_<userId>`.
const FALLBACK_SNOOZE = {
  rosa_sotto_min:      '/fanta/my-team',
  nominations_altri:   '/fanta/nominations',
  mercato_aperto:      '/mercato/inbox',
};

// GET /notifiche/snooze/:chiave
// Registra che l'utente ha letto la notifica dinamica (snooze 7 giorni),
// poi redirige alla destinazione originale della notifica.
router.get('/snooze/:chiave', requireAuth, async (req, res) => {
  const { chiave } = req.params;
  const userId = req.user.id;

  // Accetta solo redirect relativi per evitare open-redirect
  const toRaw   = req.query.to || '';
  const redirect = (toRaw.startsWith('/') && !toRaw.startsWith('//'))
    ? toRaw
    : (FALLBACK_SNOOZE[chiave] || '/fanta/my-team');

  if (Object.prototype.hasOwnProperty.call(FALLBACK_SNOOZE, chiave)) {
    const paramChiave = `notif_${chiave}_${userId}`;
    // Se passato ?n=<numero> salva il conteggio (usato da nominations_altri per riemergere se il numero aumenta)
    const valore = req.query.n !== undefined && !isNaN(parseInt(req.query.n, 10))
      ? String(parseInt(req.query.n, 10))
      : new Date().toISOString();
    await prisma.parametro.upsert({
      where:  { chiave: paramChiave },
      update: { valore },
      create: { chiave: paramChiave, valore },
    }).catch(() => {});
  }

  res.redirect(redirect);
});

// GET /notifiche/:id/leggi
// Marca una notifica banner persistente come letta e redirige alla sua destinazione.
router.get('/:id/leggi', requireAuth, async (req, res) => {
  const id     = parseInt(req.params.id, 10);
  const userId = req.user.id;

  const notifica = await prisma.notificaBanner.findUnique({
    where:  { id },
    select: { href: true },
  }).catch(() => null);

  // Segna come lette tutte le notifiche dello stesso utente che puntano allo stesso href
  if (!isNaN(id)) {
    const where = notifica?.href
      ? { userId, href: notifica.href }
      : { id, userId };
    await prisma.notificaBanner.updateMany({
      where,
      data: { letta: true },
    }).catch(() => {});
  }

  res.redirect(notifica?.href || '/fanta/movimenti');
});

module.exports = router;
