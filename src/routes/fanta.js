// src/routes/fanta.js
const express = require("express");
const router  = express.Router();
const { requireAuth } = require("../middleware/auth.middleware");
const ctrl = require("../controllers/fanta.controller");
const rinnoviCtrl = require("../controllers/rinnovi.controller");
const nominationCtrl = require("../controllers/nomination.controller");
const contrattiCtrl = require("../controllers/contratti.controller");
const proposteAstaCtrl     = require("../controllers/proposte-asta.controller");
const proposteRiscattoCtrl = require("../controllers/proposte-riscatto.controller");
const opzioniCtrl = require("../controllers/opzioni.controller");
const richiestaTaglioCtrl = require("../controllers/richiesta-taglio.controller");
const movimentoRosaCtrl   = require("../controllers/movimentoRosa.controller");

router.use(requireAuth);

router.get("/classifica",        ctrl.showClassifica);
router.get("/lista-giocatori",   ctrl.showListaGiocatori);
router.get("/rose",              ctrl.showRose);
router.get("/rose/:fantaTeamId", ctrl.showRosaDettaglio);
router.get("/regolamento",       ctrl.showRegolamento);
router.get("/storico-aste",      ctrl.showStoricoAste);
router.get("/archivio-mercato",  ctrl.showArchivioMercato);
router.get("/acquisti-mercato-chiuso", ctrl.showAcquistiMercatoChiuso);

// ── Rinnovi ──────────────────────────────────────────────
router.get("/rinnovi",                  rinnoviCtrl.showMieProposte);
router.get("/rinnovi/check",            ctrl.showRinnoviCheck);
router.get("/movimenti",                ctrl.showMovimenti);
router.get("/plusvalenze",              (req, res) => res.redirect(301, '/fanta/statistiche?tab=cruscotto'));
router.get("/statistiche",             ctrl.showStatistiche);
router.get("/rinnovi/pubblico",         rinnoviCtrl.showRinnoviPubblico);
router.post("/rinnovi/proposte",        rinnoviCtrl.createProposta);
router.post("/rinnovi/proposte/:id/delete", rinnoviCtrl.deleteProposta);
router.post("/rinnovi/proposte/ordina", express.json(), rinnoviCtrl.reorderProposte);

// Nominations page
router.get("/nominations", nominationCtrl.showMieNominations);

// Taglio giocatore
router.post("/contratti/:id/taglia", express.urlencoded({ extended: false }), contrattiCtrl.tagliaGiocatore);

// Richiesta taglio all'admin (rosa piena 32/32)
router.post("/richiesta-taglio", express.json(), richiestaTaglioCtrl.creaRichiesta);

// Esuberi: gestione rosa sopra il limite
router.get("/esuberi",  richiestaTaglioCtrl.showEsuberi);
router.post("/esuberi", express.urlencoded({ extended: true }), richiestaTaglioCtrl.creaEsuberoRichieste);

// Sposta giocatore tra categorie rosa (InRosa / FuoriRosa / U21)
router.post("/rose/sposta-categoria", express.urlencoded({ extended: false }), ctrl.spostaCategoriaRosa);

// Sostituzione dopo svincolo (buco rosa): promuovi un sostituto dello stesso
// reparto da FuoriRosa/U21 al posto del giocatore uscito dalla Serie A.
router.post("/rose/sostituzioni/:id/promuovi", express.urlencoded({ extended: false }), ctrl.promuoviSostitutoSvincolato);
router.post("/rose/sostituzioni/:id/ignora",   express.urlencoded({ extended: false }), ctrl.ignoraSostituzioneSvincolato);

// Segna/rimuovi giocatore come cedibile
router.post("/rose/cedibile/toggle", express.json(), ctrl.toggleCedibile);

// Proposte contratto asta
router.get("/proposte-asta", proposteAstaCtrl.showProposte);
router.get("/proposte-asta/:id/prepara", proposteAstaCtrl.showPrepara);
router.post("/proposte-asta/:id/conferma", express.urlencoded({ extended: false }), proposteAstaCtrl.confermaProposta);

// Proposte riscatto (prelazione)
router.get("/proposte-riscatto", proposteRiscattoCtrl.showProposte);
router.post("/proposte-riscatto/:id/conferma", express.urlencoded({ extended: false }), proposteRiscattoCtrl.confermaProposta);

// Opzioni notifiche
router.get("/opzioni", opzioniCtrl.showOpzioni);
router.post("/opzioni", express.urlencoded({ extended: false }), opzioniCtrl.saveOpzioni);

// ── Modifica rose (drag & drop, solo durante il periodo parametrizzato) ───────
router.get("/modifica-rosa",       ctrl.showModificaRosa);
router.post("/modifica-rosa/save", express.json(), ctrl.saveModificaRosa);

// ── Movimenti rosa (infortuni + mercato real-time) ────────────────────────────
router.get("/movimenti-rosa",      movimentoRosaCtrl.showMovimentiRosa);
router.post("/movimenti-rosa",     express.urlencoded({ extended: false }), movimentoRosaCtrl.creaMovimento);

// redirect di default
router.get("/", (req, res) => res.redirect("/fanta/classifica"));

module.exports = router;
