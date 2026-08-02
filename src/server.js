
// src/server.js
require("dotenv").config();
require("./lib/logger"); // intercetta console.log/warn/error → logs/app-YYYY-MM-DD.log

const app = require("./app");

const PORT = process.env.PORT || 3000;
//const HOST = process.env.HOST || "localhost";

process.on("unhandledRejection", (reason) => {
  console.error("❌ Unhandled Rejection:", reason);
});

const server = app.listen(PORT, () => {
  console.log(`✅ [pid=${process.pid}] Server avviato sulla porta ${PORT}`, JSON.stringify(server.address()));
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

