'use strict';
require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function main() {
  const { rows } = await pool.query(`
    SELECT
      g1.id        AS old_id,
      g1.nome,
      g1.squadra   AS old_squadra,
      g2.id        AS new_id,
      g2.squadra   AS new_squadra,
      g2.active    AS new_active,
      g2."transfermarktId" AS tmid
    FROM giocatori g1
    JOIN giocatori g2
      ON lower(trim(g1.nome)) = lower(trim(g2.nome))
      AND g1.id != g2.id
    WHERE g1.active = false
      AND (g1."transfermarktId" IS NULL OR g1."transfermarktId" = '')
      AND g2."transfermarktId" IS NOT NULL
      AND g2."transfermarktId" != ''
    ORDER BY g1.nome
  `);

  console.log(`Matches trovati: ${rows.length}`);
  rows.forEach(r =>
    console.log(`  [${r.old_id}] ${r.nome} (${r.old_squadra}) <- tmId=${r.tmid} da [${r.new_id}] ${r.new_squadra} (active=${r.new_active})`)
  );

  // Conta quanti inattivi senza tmId resterebbero dopo la copia
  const after = await pool.query(`
    SELECT COUNT(*) AS remaining
    FROM giocatori
    WHERE active = false
      AND ("transfermarktId" IS NULL OR "transfermarktId" = '')
      AND lower(trim(nome)) NOT IN (
        SELECT lower(trim(g2.nome))
        FROM giocatori g2
        WHERE g2."transfermarktId" IS NOT NULL AND g2."transfermarktId" != ''
          AND g2.id != giocatori.id
      )
  `);
  console.log(`\nDopo la copia, inattivi senza tmId rimasti: ${after.rows[0].remaining}`);
}

main().catch(e => console.error(e.message)).finally(() => pool.end());
