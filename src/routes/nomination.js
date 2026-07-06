// src/routes/nomination.js
'use strict';

const express = require('express');
const router  = express.Router();
const { requireAuth } = require('../middleware/auth.middleware');
const ctrl = require('../controllers/nomination.controller');

router.use(requireAuth);

// JSON API: create a nomination
router.post('/', ctrl.createNomination);

// Presidente: ritira una propria nomination (durante la finestra aperta)
router.delete('/:id', ctrl.ritiraNomination);

// Presidente: conferma e invia il riepilogo definitivo (flush notifica immediata)
router.post('/invia', ctrl.inviaRiepilogoNominations);

// Admin: cancel a nomination
router.post('/:id/annulla', ctrl.annullaNomination);

module.exports = router;
