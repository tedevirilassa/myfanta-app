
// src/server.js
require("dotenv").config();
require("./lib/logger"); // intercetta console.log/warn/error → logs/app-YYYY-MM-DD.log

const app = require("./app");

const PORT = process.env.PORT || 3000;
//const HOST = process.env.HOST || "localhost";

process.on("unhandledRejection", (reason) => {
  console.error("❌ Unhandled Rejection:", reason);
});

const server = app.listen(PORT, async () => {
  console.log(`✅ [pid=${process.pid}] Server avviato sulla porta ${PORT}`, JSON.stringify(server.address()));

  // Inizializza il cron manager: legge eventuali espressioni custom da parametri DB.
  try {
    await require('./lib/cron-manager').init();
    console.log('[cron-manager] Inizializzato');
  } catch (err) {
    console.warn('[cron-manager] Init fallito (uso default):', err.message);
  }

  // Step 2B: solo esecuzione manuale via admin (POST /admin/fine-stagione/step/2b/esegui|esegui-auto).
  // Cron automatico disabilitato per volontà del cliente — il pagamento degli stipendi
  // pluriennali deve essere sempre avviato consapevolmente da un admin.

  // Riepilogo nomination: email automatica 1 minuto dopo la chiusura delle nomination.
  const { scheduleRiepilogoNomination } = require('./jobs/riepilogo-nomination.job');
  scheduleRiepilogoNomination();

  // Chiusura offerte: email automatica 1 minuto dopo la chiusura delle offerte.
  const { scheduleChiusuraOfferte } = require('./jobs/chiusura-offerte.job');
  scheduleChiusuraOfferte();

  // Dump offline: xlsx giornaliero alle 00:01.
  const { scheduleOfflineDump } = require('./jobs/offline-dump.job');
  scheduleOfflineDump();

  // Riepilogo mercato P2P: email + banner ogni lunedì alle 08:00.
  const { scheduleRiepilogoMercatoP2P } = require('./jobs/riepilogo-mercato-p2p.job');
  scheduleRiepilogoMercatoP2P();

  // Snapshot assenza nomination: snapshot automatico se nessuna nomination nelle ultime 2 settimane.
  const { scheduleSnapshotAssenzaNomination } = require('./jobs/snapshot-assenza-nomination.job');
  scheduleSnapshotAssenzaNomination();

  // Sync Transfermarkt automatico: ogni 2 giorni alle 03:00 (skipUnchanged + riallinea ruoli liberi).
  const { scheduleSyncTM } = require('./jobs/cron-sync-tm.job');
  scheduleSyncTM();

  // Notifica svincoli inattivi: ogni mercoledì alle 10:00.
  const { scheduleSvincoliAlert } = require('./jobs/cron-svincoli-alert.job');
  scheduleSvincoliAlert();

  // Auto-decadenza prelazioni scadute: ogni giorno alle 01:00.
  const { schedulePrelazioniDecay } = require('./jobs/cron-prelazioni-decay.job');
  schedulePrelazioniDecay();

  // Scadenza sostituzioni obbligatorie dopo svincolo: ogni giorno alle 00:30.
  // Auto-promuove il primo sostituto idoneo o segnala (WhatsApp gruppo di
  // default) quando serve assegnare un giocatore d'ufficio.
  const { scheduleSostituzioniScadenza } = require('./jobs/cron-sostituzioni-scadenza.job');
  scheduleSostituzioniScadenza();

  // Acquisti d'asta fatti a MERCATO CHIUSO (Art. 20): alla decorrenza (apertura
  // del mercato standard) applica il taglio dichiarato, addebita lo stipendio
  // sul valore aggiornato e inserisce il giocatore in rosa. Ogni giorno alle 05:30.
  const { scheduleAcquistiDifferiti } = require('./jobs/cron-acquisti-differiti.job');
  scheduleAcquistiDifferiti();

  // Snapshot finanziario settimanale: ogni domenica alle 23:00.
  const { scheduleSnapshotWeekly } = require('./jobs/cron-snapshot-weekly.job');
  scheduleSnapshotWeekly();

  // Fine stagione — Step 2 (decisione rinnovi): 30 giugno 05:00.
  const { scheduleFineStagioneStep2 } = require('./jobs/cron-fine-stagione-step2.job');
  scheduleFineStagioneStep2();

  // Fine stagione — Rollover step 3+4 (svincoli + rinnovi): 1° luglio 02:00.
  const { scheduleFineStagioneRollover } = require('./jobs/cron-fine-stagione-rollover.job');
  scheduleFineStagioneRollover();

  // Anteprima giornaliera: email agli admin alle 09:00 con preview delle attività del giorno successivo.
  const { scheduleAnteprimaGiornaliera } = require('./jobs/cron-anteprima-giornaliera.job');
  scheduleAnteprimaGiornaliera();

  // Reset bimestrale flag cedibile su tutti i giocatori.
  const { scheduleCedibiliReset } = require('./jobs/cron-cedibili-reset.job');
  scheduleCedibiliReset();

  // Esegue automaticamente gli ObbligoRicompra scaduti.
  const { scheduleCronClausolaObbligo } = require('./jobs/cron-clausola-obbligo.job');
  scheduleCronClausolaObbligo();

  // Alert apertura periodo modifica rose: WA al gruppo P2P + banner/email ai
  // presidenti il giorno in cui si apre la finestra (auto dopo la giornata
  // parametrizzata o manuale).
  const { scheduleRosaModAlert, runCatchUpRosaModAlert } = require('./jobs/rosa-mod-alert.job');
  scheduleRosaModAlert();
  // Controlla subito all'avvio: se la finestra è già aperta e non è stato ancora
  // inviato l'avviso per questa apertura, invia (catch-up server spento).
  runCatchUpRosaModAlert().catch(() => {});

  // Botteghino giornata: accredito 2M ai team che giocano in casa ogni giorno alle 23:00
  // (attivo solo nelle date di campionato, vedi src/data/calendario-botteghino.csv).
  const { scheduleBotteghino, runCatchUp } = require('./jobs/cron-botteghino.job');
  scheduleBotteghino();
  // Catch-up all'avvio: recupera eventuali giornate non accreditate (server spento alle 23:00).
  runCatchUp();

  // WhatsApp Web client: inizializza in background (QR code su /admin/whatsapp).
  const whatsappService = require('./services/whatsapp.service');
  whatsappService.initWhatsApp();
});

server.on("close", () => console.log(`⚠️  [pid=${process.pid}] server CLOSED`));

server.on("error", (err) => {
  console.error(`❌ [pid=${process.pid}] Server error: ${err.code}`, err.message);
  process.exit(1);
});

process.on("exit", (code) => console.log(`🚪 [pid=${process.pid}] exit code=${code}`));

