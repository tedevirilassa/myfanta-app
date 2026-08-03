require('dotenv').config();
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const sql = `
  SELECT
    COUNT(*)                                              AS totale,
    COUNT(*) FILTER (WHERE "dataNascita" IS NOT NULL)    AS con_data_nascita,
    COUNT(*) FILTER (WHERE "dataNascita" IS NULL)        AS senza_data_nascita,
    COUNT(*) FILTER (WHERE active = true)                AS attivi
  FROM giocatori
  WHERE "transfermarktId" IS NULL OR "transfermarktId" = ''
`;

pool.query(sql).then(r => {
  const row = r.rows[0];
  console.log('Totale senza TM ID:     ', row.totale);
  console.log('  - con dataNascita:    ', row.con_data_nascita, '(matching ad alta confidenza possibile)');
  console.log('  - senza dataNascita:  ', row.senza_data_nascita, '(solo matching per nome)');
  console.log('  - attivi:             ', row.attivi);
  pool.end();
}).catch(e => { console.error(e.message); pool.end(); });


pool.query(sql).then(r => {
  console.log('Totale senza transfermarktId:', r.rows.length, '\n');
  r.rows.forEach(p => {
    const stato  = p.active ? '[A]' : '[I]';
    const squadra = (p.squadra || '—').padEnd(15);
    console.log(`${String(p.id).padStart(4)}  ${stato}  ${p.ruolo}  ${squadra}  ${p.nome}`);
  });
  pool.end();
}).catch(e => { console.error(e.message); pool.end(); });
