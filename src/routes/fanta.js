// src/routes/fanta.js
const express = require("express");
const router  = express.Router();
const { requireAuth } = require("../middleware/auth.middleware");
const ctrl = require("../controllers/fanta.controller");
const rinnoviCtrl = require("../controllers/rinnovi.controller");
const nominationCtrl = require("../controllers/nomination.controller");
const contrattiCtrl = require("../controllers/contratti.controller");
const proposteAstaCtrl = require("../controllers/proposte-asta.controller");
const opzioniCtrl = require("../controllers/opzioni.controller");

router.use(requireAuth);

router.get("/classifica",        ctrl.showClassifica);
router.get("/riepilogo",         ctrl.showRiepilogo);
router.get("/presidente/:nome",  ctrl.showPresidente);
router.get("/giocatori",         ctrl.showGiocatori);
router.get("/lista-giocatori",   ctrl.showListaGiocatori);
router.get("/finanze",           ctrl.showFinanze);
router.get("/diario",            ctrl.showDiario);
router.get("/log",               ctrl.showLog);
router.get("/rose",              ctrl.showRose);
router.get("/rose/:fantaTeamId", ctrl.showRosaDettaglio);
router.get("/regolamento",       ctrl.showRegolamento);
router.get("/storico-aste",      ctrl.showStoricoAste);
router.get("/archivio-mercato",  ctrl.showArchivioMercato);

// ── Rinnovi ──────────────────────────────────────────────
router.get("/rinnovi",                  rinnoviCtrl.showMieProposte);
router.get("/rinnovi/check",            ctrl.showRinnoviCheck);
router.get("/movimenti",                ctrl.showMovimenti);
router.get("/plusvalenze",              ctrl.showPlusvalenze);
router.get("/statistiche",             ctrl.showStatistiche);
router.get("/rinnovi/pubblico",         rinnoviCtrl.showRinnoviPubblico);
router.post("/rinnovi/proposte",        rinnoviCtrl.createProposta);
router.post("/rinnovi/proposte/:id/delete", rinnoviCtrl.deleteProposta);
router.post("/rinnovi/proposte/ordina", express.json(), rinnoviCtrl.reorderProposte);

// Nominations page
router.get("/nominations", nominationCtrl.showMieNominations);

// Taglio giocatore
router.post("/contratti/:id/taglia", express.urlencoded({ extended: false }), contrattiCtrl.tagliaGiocatore);

// Proposte contratto asta
router.get("/proposte-asta", proposteAstaCtrl.showProposte);
router.post("/proposte-asta/:id/conferma", express.urlencoded({ extended: false }), proposteAstaCtrl.confermaProposta);

// Opzioni notifiche
router.get("/opzioni", opzioniCtrl.showOpzioni);
router.post("/opzioni", express.urlencoded({ extended: false }), opzioniCtrl.saveOpzioni);

// ── Modifica rose (drag & drop, solo durante il periodo parametrizzato) ───────
router.get("/modifica-rosa",       ctrl.showModificaRosa);
router.post("/modifica-rosa/save", express.json(), ctrl.saveModificaRosa);

// redirect di default
router.get("/", (req, res) => res.redirect("/fanta/classifica"));

module.exports = router;
