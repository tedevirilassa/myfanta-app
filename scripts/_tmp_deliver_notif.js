require("dotenv").config();
const { createNotificaBanner } = require("../src/services/notifiche.service");
const { sendNotifEmail } = require("../src/services/email.service");

function log(o) { process.stdout.write(JSON.stringify(o, null, 2) + "\n"); }

async function main() {
  // Valori reali dal DB (prelazione #4 / proposta #2, contratto #231)
  const g = { nome: "Rafik Belghali", squadra: "Torino" };
  const dataFineStr = "07-2027";
  const scadenzaStr = "15/09/2026";
  const finestraNome = "Mercato estivo";
  const valTM = 12.0, stipendio = 1.2, costoTotale = 13.2;
  const userId = 6; // Giulio
  const APP_URL = process.env.APP_URL || "https://legamanageriale.it";

  const bannerMsg =
    `🔄 ${g.nome} è rientrato in Serie A (${g.squadra})! ` +
    `Avevi un contratto con lui fino a ${dataFineStr}. ` +
    `Hai diritto di prelazione esclusiva fino al ${scadenzaStr} (${finestraNome}).`;

  const subject = `🔄 ${g.nome} è tornato in Serie A — scegli il riscatto`;
  const html = `
    <p><strong>${g.nome}</strong> è stato acquistato da <strong>${g.squadra}</strong>
      ed è tornato in Serie A.</p>
    <p>Il tuo team <strong>BOrdello e PEcorina</strong> aveva ancora un contratto
      con lui (scadenza: <strong>${dataFineStr}</strong>).</p>
    <p>Hai diritto di <strong>prelazione esclusiva</strong>: nessun altro presidente
      potrà acquisire ${g.nome} fino al <strong>${scadenzaStr}</strong>.</p>
    <p>È stata preparata una <strong>bozza di riscatto</strong> direttamente a tuo nome.
      Entro quella data puoi scegliere durata del contratto e posizione in rosa —
      senza passare dall'asta.</p>
    <p><strong>Costo riscatto stimato: ${costoTotale.toFixed(2)} M</strong>
      (valore TM ${valTM.toFixed(2)} M + stipendio ${stipendio.toFixed(2)} M)</p>
    <p><a href="${APP_URL}/fanta/proposte-riscatto">Vai alla pagina riscatto</a></p>
  `;

  log({ step: "TESTI", bannerMsg, subject });

  const bannerRes = await createNotificaBanner(userId, bannerMsg, "/fanta/proposte-riscatto");
  log({ step: "BANNER", res: bannerRes });

  const emailRes = await sendNotifEmail(userId, subject, html);
  log({ step: "EMAIL", res: emailRes });

  await new Promise((r) => setTimeout(r, 500)); // margine per flush SMTP
}
main().catch((e) => { console.error("ERR", e); process.exit(1); });
