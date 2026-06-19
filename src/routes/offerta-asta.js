// src/routes/offerta-asta.js
'use strict';

const express = require('express');
const router  = express.Router();
const { requireAuth } = require('../middleware/auth.middleware');
const ctrl = require('../controllers/offerta-asta.controller');

router.use(requireAuth);

router.post('/', ctrl.createOfferta);

module.exports = router;
