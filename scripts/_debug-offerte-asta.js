'use strict';
require('dotenv').config();
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false });

pool.query(`
  SELECT id, "userId", "giocatoreId", "auctionDate", revealed, priorita,
         LEFT(COALESCE("encryptedPayload", 'NULL'), 80) AS ep_preview,
         LENGTH("encryptedPayload") AS ep_len
  FROM offerte_asta
  ORDER BY "auctionDate" DESC
  LIMIT 15
`).then(r => {
  r.rows.forEach(row => console.log(JSON.stringify(row)));
  pool.end();
}).catch(e => { console.error(e.message); pool.end(); });
