// src/controllers/opzioni.controller.js
'use strict';

const prisma = require('../lib/prisma');
const { logAction } = require('../services/log.service');
const { CATALOG, getPreferenzeUtente, savePreferenze } = require('../services/notifica-preferenze.service');

// GET /fanta/opzioni
async function showOpzioni(req, res) {
  const preferenze = await getPreferenzeUtente(req.user.id);
  res.render('fanta/opzioni', {
    currentUser: req.user,
    catalog: CATALOG,
    preferenze,
    error:   req.query.error   ? decodeURIComponent(req.query.error)   : null,
    message: req.query.message ? decodeURIComponent(req.query.message) : null,
  });
}

// POST /fanta/opzioni
async function saveOpzioni(req, res) {
  const notifWhatsapp = req.body.notifWhatsapp === 'on';

  await prisma.user.update({
    where: { id: req.user.id },
    data:  { notifWhatsapp },
  });

  // Salva preferenze per tipo
  const prefsMap = {};
  for (const tipo of CATALOG.map(c => c.key)) {
    const canale = req.body[`notif_${tipo}`];
    if (canale && ['banner', 'email', 'entrambi', 'niente'].includes(canale)) {
      prefsMap[tipo] = canale;
    }
  }
  await savePreferenze(req.user.id, prefsMap);

  await logAction({
    azione:    'UPDATE',
    entita:    'utente',
    entitaId:  req.user.id,
    dettaglio: { tipo: 'preferenze-notifiche', prefsMap, notifWhatsapp },
    adminId:   req.user.id,
  });

  return res.redirect('/fanta/opzioni?message=' + encodeURIComponent('Preferenze salvate.'));
}

module.exports = { showOpzioni, saveOpzioni };
