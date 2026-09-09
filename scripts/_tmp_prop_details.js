require("dotenv").config();
const { Pool } = require("pg");
function log(o) { process.stdout.write(JSON.stringify(o, null, 2) + "\n"); }
async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const r = await pool.query(`
    SELECT c."dataFine", c.valido,
           r."prezzoRiscatto", r.stipendio, r."costoTotale", r."scadenzaAt", r.status,
           g.nome, g.squadra, g.valore
    FROM prelazioni p
    JOIN proposte_riscatto r ON r."prelazioneId" = p.id
    JOIN contratti c ON c.id = p."contrattoPrecId"
    JOIN giocatori g ON g.id = p."giocatoreId"
    WHERE p."giocatoreId" = 712`);
  log({ rows: r.rows });
  await pool.end();
}
main().catch(e => { console.error(e); process.exit(1); });
