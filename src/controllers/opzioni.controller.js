// src/controllers/opzioni.controller.js
'use strict';

const prisma = require('../lib/prisma');
const { logAction } = require('../services/log.service');

// GET /fanta/opzioni
async function showOpzioni(req, res) {
  res.render('fanta/opzioni', {
    currentUser: req.user,
    error:   req.query.error   ? decodeURIComponent(req.query.error)   : null,
    message: req.query.message ? decodeURIComponent(req.query.message) : null,
  });
}

// POST /fanta/opzioni
async function saveOpzioni(req, res) {
  const notifEmail    = req.body.notifEmail    === 'on';
  const notifBanner   = req.body.notifBanner   === 'on';
  const notifWhatsapp = req.body.notifWhatsapp === 'on';

  const pre = { notifEmail: req.user.notifEmail, notifBanner: req.user.notifBanner, notifWhatsapp: req.user.notifWhatsapp };

  await prisma.user.update({
    where: { id: req.user.id },
    data:  { notifEmail, notifBanner, notifWhatsapp },
  });

  await logAction({
    azione:    'UPDATE',
    entita:    'utente',
    entitaId:  req.user.id,
    dettaglio: { tipo: 'preferenze-notifiche', prima: pre, dopo: { notifEmail, notifBanner, notifWhatsapp } },
    adminId:   req.user.id,
  });

  return res.redirect('/fanta/opzioni?message=' + encodeURIComponent('Preferenze salvate.'));
}

module.exports = { showOpzioni, saveOpzioni };
