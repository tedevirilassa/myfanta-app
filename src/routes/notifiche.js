'use strict';
// src/routes/notifiche.js
// GET /notifiche/:id/leggi → marca la notifica come letta e reindirizza

const express = require('express');
const router  = express.Router();
const prisma  = require('../lib/prisma');
const { requireAuth } = require('../middleware/auth.middleware');

router.get('/:id/leggi', requireAuth, async (req, res) => {
  const id     = parseInt(req.params.id, 10);
  const userId = req.user.id;

  if (!isNaN(id)) {
    await prisma.notificaBanner.updateMany({
      where: { id, userId }, // updateMany per sicurezza: solo se appartiene all'utente
      data:  { letta: true },
    }).catch(() => {}); // ignora errori (es. notifica già letta o non trovata)
  }

  // Redirect all'href memorizzata o fallback
  const notifica = await prisma.notificaBanner.findUnique({
    where:  { id },
    select: { href: true },
  }).catch(() => null);

  res.redirect(notifica?.href || '/fanta/movimenti');
});

module.exports = router;
