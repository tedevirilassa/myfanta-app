// scripts/_tmp_ghost_probe.js — diagnosi contratti "ghost" (solo lettura)
require('dotenv').config();
const { Pool } = require('pg');

(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const oggi = new Date();

  // 1) valido=false AND player inactive
  const r1 = await pool.query(`
    SELECT c.id, c."dataFine", c.valido, c.destinazione, c."fantaTeamId", c."tipo",
           g.nome, g.active,
           (SELECT count(*) FROM contratti c2
             WHERE c2."giocatoreId" = c."giocatoreId" AND c2."fantaTeamId" <> c."fantaTeamId") AS altri_contratti
    FROM contratti c
    JOIN giocatori g ON g.id = c."giocatoreId"
    WHERE c.valido = false AND g.active = false
    ORDER BY c."dataFine" DESC NULLS LAST
    LIMIT 60
  `);
  console.log('=== valido=false AND giocatore inactive:', r1.rowCount, 'trovati (primi 60) ===');
  for (const r of r1.rows) {
    const df = r.dataFine ? r.dataFine.toISOString().slice(0, 10) : 'NULL';
    const futuro = r.dataFine && r.dataFine > oggi;
    console.log([r.id, df, futuro ? 'FUTURO' : 'passato', 'dest=' + r.destinazione, 'team=' + r.fantaTeamId, r.nome, 'altri=' + r.altri_contratti].join(' | '));
  }

  // 2) conteggi per combinazioni
  const r2 = await pool.query(`
    SELECT
      count(*) FILTER (WHERE c.valido = false AND g.active = false AND c."dataFine" > $1) AS ghost_futuro,
      count(*) FILTER (WHERE c.valido = false AND g.active = false AND (c."dataFine" IS NULL OR c."dataFine" <= $1)) AS ghost_passato,
      count(*) FILTER (WHERE c.valido = true AND g.active = false AND c."dataFine" < $1) AS valido_scaduto,
      count(*) FILTER (WHERE c.valido = true AND g.active = false AND c."dataFine" >= $1) AS valido_futuro
    FROM contratti c JOIN giocatori g ON g.id = c."giocatoreId"
  `, [oggi]);
  console.log('\n=== conteggi (oggi=' + oggi.toISOString().slice(0,10) + ') ===');
  console.log(JSON.stringify(r2.rows[0], null, 2));

  await pool.end();
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
