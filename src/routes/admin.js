// src/routes/admin.js
const express = require("express");
const router = express.Router();
const multer = require('multer');
const { requireAuth, requireAdmin } = require("../middleware/auth.middleware");
const ctrl = require("../controllers/admin.controller");
const rinnoviCtrl = require("../controllers/rinnovi.controller");
const { attivaTrattativeDifferite, showAdminDifferiti, adminModificaDifferito, adminAnnullaDifferito } = require("../controllers/mercato.controller");
const richiestaTaglioCtrl = require("../controllers/richiesta-taglio.controller");

// multer in-memory per upload DOCX (max 10MB)
const _upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// ── Stop impersonate (PRIMA di requireAdmin!) ────────────
// Accessibile anche all'utente impersonato (potrebbe non essere admin):
// basta requireAuth. Necessaria per uscire dall'impersonificazione.
router.post("/stop-impersonate", requireAuth, ctrl.stopImpersonate);

// Tutte le altre rotte admin richiedono autenticazione + ruolo ADMIN
router.use(requireAuth, requireAdmin);

router.get('/dashboard', ctrl.showAdminDashboard);

// ── Job automatico: attiva trasferimenti differiti (debounce 1h) ─────────────
let _ultimoCheckDifferiti = 0;
router.use(async (req, res, next) => {
  const ora = Date.now();
  if (ora - _ultimoCheckDifferiti > 60 * 60 * 1000) {
    _ultimoCheckDifferiti = ora;
    attivaTrattativeDifferite().catch((e) => console.error("[job differiti]", e.message));
  }
  next();
});

// ── Impersonificazione ─────────────────────────────────
router.post("/users/:id/impersonate", ctrl.startImpersonate);

// ── Rinnovi (admin) ──────────────────────────────────────
router.get("/rinnovi",            rinnoviCtrl.showAdminRinnovi);
router.post("/rinnovi/finalizza", rinnoviCtrl.finalizzaRinnovi);

// ── Richieste di taglio dai presidenti ──────────────────
router.get ("/richieste-taglio",              richiestaTaglioCtrl.listAdmin);
router.post("/richieste-taglio/:id/approva",  express.urlencoded({ extended: false }), richiestaTaglioCtrl.approvaRichiesta);
router.post("/richieste-taglio/:id/rifiuta",  express.urlencoded({ extended: false }), richiestaTaglioCtrl.rifiutaRichiesta);

// ── Movimenti rosa (infortuni — approva / rifiuta) ───────
const movimentoRosaCtrl = require("../controllers/movimentoRosa.controller");
router.get ("/movimenti-rosa",              movimentoRosaCtrl.showMovimentiRosaAdmin);
router.post("/movimenti-rosa/:id/approva",  express.urlencoded({ extended: false }), movimentoRosaCtrl.approvaMovimento);
router.post("/movimenti-rosa/:id/rifiuta",  express.urlencoded({ extended: false }), movimentoRosaCtrl.rifiutaMovimento);

// ── Svincoli giocatori inattivi ─────────────────────────
router.get("/svincoli-inattivi",          ctrl.listSvincoliInattivi);
router.post("/svincoli-inattivi/applica", ctrl.approveSvincoliInattivi);

// ── Strumenti Manuali (hub funzioni automatizzate) ──────
router.get("/manual-old", ctrl.showManualOld);

// ── Cron Jobs ────────────────────────────────────────────
router.get("/cron-jobs",             ctrl.showCronJobs);
router.post("/cron-jobs/:id/save",   express.urlencoded({ extended: false }), ctrl.saveCronExpr);
router.post("/cron-jobs/:id/reset",  ctrl.resetCronExpr);
router.post("/cron-jobs/:id/run",    ctrl.runCronJob);

// ── Fine stagione (rollover 30 giugno) ──────────────────
const fineStagioneCtrl = require("../controllers/fine-stagione.controller");
router.get("/fine-stagione",         fineStagioneCtrl.showFineStagione);
router.post("/fine-stagione/esegui", fineStagioneCtrl.eseguiFineStagione);
// Step manuali (preview + esegui, ognuno in transazione a sé, ordine libero)
router.post("/fine-stagione/step/1/preview", fineStagioneCtrl.previewStep1);
router.post("/fine-stagione/step/1/esegui",  fineStagioneCtrl.eseguiStep1);
router.post("/fine-stagione/step/2/preview", fineStagioneCtrl.previewStep2);
router.post("/fine-stagione/step/2/esegui",  fineStagioneCtrl.eseguiStep2);
router.post("/fine-stagione/step/2b/preview", fineStagioneCtrl.previewStep2B);
router.post("/fine-stagione/step/2b/esegui",  fineStagioneCtrl.eseguiStep2B);
router.post("/fine-stagione/step/2b/esegui-auto", fineStagioneCtrl.eseguiStep2BAuto);
router.get ("/fine-stagione/step/2b/status", fineStagioneCtrl.statusStep2BAuto);
router.post("/fine-stagione/step/2b/annulla", fineStagioneCtrl.annullaStep2B);
// Veto per il rollover automatico (step 3+4) del 1° luglio
router.post("/fine-stagione/rollover/blocca",  fineStagioneCtrl.bloccaRolloverAuto);
router.post("/fine-stagione/rollover/sblocca", fineStagioneCtrl.sbloccaRolloverAuto);
router.post("/fine-stagione/step/3/preview", fineStagioneCtrl.previewStep3);
router.post("/fine-stagione/step/3/esegui",  fineStagioneCtrl.eseguiStep3);
router.post("/fine-stagione/step/4/preview", fineStagioneCtrl.previewStep4);
router.post("/fine-stagione/step/4/esegui",  fineStagioneCtrl.eseguiStep4);

router.get("/users", ctrl.listUsers);
router.post("/users/:id/save-fields", ctrl.saveUserFields);
router.get("/pannello", ctrl.showPannello);
router.get("/contratti/riepilogo", ctrl.listContrattiRiepilogo);
router.get("/contratti/ghost",     ctrl.showContrattiGhost);
router.get("/contratti/nuovo", ctrl.showNuovoContratto);
router.post("/contratti/nuovo", ctrl.saveNuovoContratto);
router.post("/contratti/:id/edit", ctrl.saveEditContratto);
// /delete e /annulla fanno la stessa cosa: annullano la stipula e ripristinano
// la situazione finanziaria precedente. Manteniamo entrambe le route per
// retro-compatibilità dell'UI (drawer "🗑 Elimina" e ↶ "Annulla stipula").
router.post("/contratti/:id/delete", ctrl.annullaContratto);
router.post("/contratti/:id/annulla", ctrl.annullaContratto);
router.get("/log", ctrl.listLog);
router.post("/log/:id/rollback", ctrl.rollbackLog);
router.get("/users/invite", ctrl.showInvite);
router.post("/users/invite", ctrl.inviteUser);
router.get("/users/:id/edit-profile", ctrl.showEditProfile);
router.post("/users/:id/edit-profile", ctrl.saveEditProfile);
router.post("/users/:id/inline-profile", ctrl.inlineEditUser);
router.post("/users/:id/toggle", ctrl.toggleActive);
router.post("/users/:id/delete", ctrl.deleteUser);
router.post("/users/:id/reset-password", ctrl.resetPassword);
router.post("/users/:id/change-role", ctrl.changeRole);
router.post("/giocatori", ctrl.createGiocatore);
router.post("/giocatori/:id", ctrl.updateGiocatore);
router.post("/giocatori/:id/delete", ctrl.deleteGiocatore);
router.post("/fanta-teams/:id/assign", ctrl.assignFantaTeam);
router.get("/situazione-finanziaria", ctrl.listSituazioneFinanziaria);
router.post("/situazione-finanziaria/:id/assign", ctrl.assignFantaTeamToSituazione);
router.post("/situazione-finanziaria/:id/crediti", ctrl.adjustCrediti);
router.get("/export-quotazioni-csv", ctrl.exportQuotazioniCsv);
router.get("/calendario-azioni", ctrl.showCalendarioAzioni);
router.post("/calendario-azioni/date", ctrl.saveCalendarioDate);
router.get("/parametri", ctrl.listParametri);
router.post("/parametri/serie-a-teams", ctrl.saveSerieATeams);
router.post("/parametri/serie-a-catalogo/add", ctrl.addSerieATeam);
router.post("/parametri/serie-a-catalogo/remove", ctrl.removeSerieATeam);
router.post("/parametri/init-ruoli-tm", ctrl.initRuoliTM);
router.post("/parametri/nomination-calendario", ctrl.saveNominationCalendario);
router.post("/parametri/rosa-mod-date", ctrl.saveParametroRoseMod);
router.post("/parametri/rosa-mod-auto", ctrl.saveParametroRosaModAuto);
router.post("/parametri/sync-tm-cadenza", ctrl.saveParametroSyncTmCadenza);
router.post("/parametri/sync-tm-reset-timer", ctrl.resetSyncTmTimer);
router.post("/parametri/botteghino/config", ctrl.saveBotteghinoConfig);
router.post("/parametri/botteghino/upload", _upload.single('csv'), ctrl.uploadBotteghinoCalendario);
router.post("/parametri/:id", ctrl.saveParametro);
router.get("/rosa", ctrl.listRosa);
router.get("/rosa/:fantaTeamId", ctrl.showRosa);
router.post("/rosa/:fantaTeamId", ctrl.saveRosa);
router.get("/premi/classifica", ctrl.showPremiClassifica);
router.post("/premi/classifica", ctrl.savePremiClassifica);
router.get("/premi",       ctrl.showPremiCombinati);
router.get("/premi/:tipo", ctrl.showPremi);
router.post("/premi/:tipo", ctrl.savePremi);
router.post("/sync-quotazioni", ctrl.syncQuotazioni);
router.get("/sync-transfermarkt", ctrl.showSyncTransfermarkt);
router.get("/sync-transfermarkt/check-oggi", ctrl.checkScrapingOggi);
router.post("/sync-transfermarkt/scrape", ctrl.runScrapeTransfermarkt);
router.post("/sync-transfermarkt/import", ctrl.importTransfermarkt);
router.get("/realign-ruoli", ctrl.showRealignRuoli);
router.post("/realign-ruoli/apply", ctrl.applyRealignRuoli);

router.get("/mercato/differiti",              showAdminDifferiti);
router.post("/mercato/differiti/:id/modifica", adminModificaDifferito);
router.post("/mercato/differiti/:id/annulla",  adminAnnullaDifferito);

// ── Assegnazione asta ────────────────────────────────────
const astaAssCtrl = require("../controllers/asta-assignment.controller");
router.get("/asta/:auctionDate/assegna",  astaAssCtrl.showAssegna);
router.post("/asta/:auctionDate/assegna", express.urlencoded({ extended: false }), astaAssCtrl.applyAssegna);
router.post("/asta/:auctionDate/annulla", express.urlencoded({ extended: false }), astaAssCtrl.annullaProposte);
router.post("/asta/:auctionDate/offerta-manuale", express.urlencoded({ extended: false }), astaAssCtrl.inserisciOffertaManuale);

// ── Snapshot finanziari ──────────────────────────────────
const snapCtrl = require("../controllers/snapshot-finanze.controller");
router.get ("/snapshots-finanziari",            snapCtrl.listSnapshots);
router.post("/snapshots-finanziari",            snapCtrl.creaSnapshot);
router.get ("/snapshots-finanziari/api/list",   snapCtrl.apiList);
router.get ("/snapshots-finanziari/:id",        snapCtrl.getSnapshot);
router.post("/snapshots-finanziari/:id/delete", snapCtrl.deleteSnapshot);
// ── Prelazioni ───────────────────────────────────────────────────────────────
router.get ("/prelazioni",                       ctrl.listPrelazioni);
router.post("/prelazioni/:id/decadi",            ctrl.decadiPrelazione);
router.post("/prelazioni/:id/crea-proposta",     ctrl.creaPropostaRiscatto);

// ── Modifica Rose (drag & drop) ──────────────────────────────────────────────
router.get ("/rose_mod_test",       ctrl.showRoseModTest);
router.post("/rose_mod_test/save",  ctrl.saveRoseModCategorie);

// ── WhatsApp ─────────────────────────────────────────────────────────────────
router.get ("/whatsapp",                  ctrl.getWhatsappPage);
router.get ("/whatsapp/status",           ctrl.getWhatsappStatus);
router.get ("/whatsapp/groups",           ctrl.getWhatsappGroups);
router.post("/whatsapp/reinit",           ctrl.reinitWhatsapp);
router.post("/whatsapp/reset",            ctrl.resetWhatsappSession);
router.post("/whatsapp/send-test",        ctrl.sendWhatsappTest);
router.post("/whatsapp/refresh-groups",   ctrl.refreshWhatsappGroups);
router.post("/whatsapp/resend",           ctrl.resendWhatsapp);
router.post("/whatsapp/rosa-mod-alert",   async (req, res) => {
  try {
    const { triggerRosaModAlert } = require('../jobs/rosa-mod-alert.job');
    await triggerRosaModAlert();
    res.json({ ok: true, message: 'Messaggio WA apertura modifica rose inviato' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── Regolamento ────────────────────────────────────────────────────────────────
router.get ("/regolamento",         ctrl.showRegolamentoAdmin);
router.post("/regolamento/upload",  _upload.single('docx'), ctrl.uploadRegolamento);

module.exports = router;
