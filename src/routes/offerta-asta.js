// src/routes/offerta-asta.js
'use strict';

const express = require('express');
const router  = express.Router();
const { requireAuth } = require('../middleware/auth.middleware');
const ctrl = require('../controllers/offerta-asta.controller');

router.use(requireAuth);

router.post('/',              ctrl.createOfferta);
router.post('/batch',         ctrl.createOffertaBatch);
router.post('/rivela',        ctrl.rivellaOfferte);
router.delete('/:id/singola', ctrl.deleteOffertaSingola);
router.delete('/:id',         ctrl.deleteOfferta);

module.exports = router;
