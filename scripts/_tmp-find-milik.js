'use strict';
require('dotenv').config();
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false });
pool.query(`
  SELECT id, nome, squadra FROM giocatori
  WHERE LOWER(nome) LIKE '%milik%'
`).then(r => {
  r.rows.forEach(row => console.log(JSON.stringify(row)));
  pool.end();
}).catch(e => { console.error(e.message); pool.end(); });
