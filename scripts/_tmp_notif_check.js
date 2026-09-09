require("dotenv").config();
const { Pool } = require("pg");

function log(o) { process.stdout.write(JSON.stringify(o, null, 2) + "\n"); }

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });

  // Preferenze notifica di Giulio (user 6)
  const u = await pool.query(`SELECT id, nickname, email, "notifBanner", "notifEmail", "notifWhatsapp" FROM fantapresidenti WHERE id = 6`);
  log({ step: "GIULIO", rows: u.rows });

  // Banner recenti per Giulio
  const b = await pool.query(`
    SELECT id, messaggio, href, "createdAt" FROM notifiche_banner
    WHERE "userId" = 6 ORDER BY "createdAt" DESC LIMIT 15`);
  log({ step: "BANNER_GIULIO", rows: b.rows });

  // Eventuali banner recenti di chiunque che citino Belghali/prelazione
  const b2 = await pool.query(`
    SELECT n.id, u.nickname, n.messaggio, n.href, n."createdAt"
    FROM notifiche_banner n JOIN fantapresidenti u ON u.id = n."userId"
    WHERE n."createdAt" >= now() - interval '3 days'
    ORDER BY n."createdAt" DESC LIMIT 25`);
  log({ step: "BANNER_RECENTI_TUTTI", rows: b2.rows });

  // PropostaRiscatto/Prelazione per verificare lo stato
  const p = await pool.query(`
    SELECT p.id AS prel_id, p.stato, p."createdAt" AS prel_creata,
           r.id AS prop_id, r.status, r."createdAt" AS prop_creata,
           u.email, u.nickname
    FROM prelazioni p
    LEFT JOIN proposte_riscatto r ON r."prelazioneId" = p.id
    LEFT JOIN fantapresidenti u ON u.id = p."userId"
    WHERE p."giocatoreId" = 712`);
  log({ step: "PRELAZIONE_712", rows: p.rows });

  await pool.end();
}
main().catch((e) => { console.error(e); process.exit(1); });
