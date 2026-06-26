'use strict';
require('dotenv').config();
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false });
pool.query(`
  SELECT fp.id, fp.email, fp.nickname, fp.role,
         ft.id AS ft_id, ft.nome AS team
  FROM fantapresidenti fp
  LEFT JOIN fanta_teams ft ON ft."userId" = fp.id
  WHERE fp."isActive" = true
  ORDER BY fp.id
`).then(r => {
  r.rows.forEach(row => console.log(JSON.stringify(row)));
  pool.end();
}).catch(e => { console.error(e.message); pool.end(); });
