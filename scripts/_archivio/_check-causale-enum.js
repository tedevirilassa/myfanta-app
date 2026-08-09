'use strict';
require('dotenv').config();
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

pool.query('SELECT unnest(enum_range(NULL::"CausaleFinanziaria"))::text AS val')
  .then(r => {
    console.log('Valori enum CausaleFinanziaria:');
    r.rows.forEach(x => console.log(' -', x.val));
    pool.end();
  })
  .catch(e => { console.error(e.message); pool.end(); });
