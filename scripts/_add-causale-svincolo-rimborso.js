'use strict';
require('dotenv').config();
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

pool.query("ALTER TYPE \"CausaleFinanziaria\" ADD VALUE IF NOT EXISTS 'SVINCOLO_RIMBORSO'")
  .then(() => { console.log('OK: SVINCOLO_RIMBORSO aggiunto all\'enum'); pool.end(); })
  .catch(e => { console.error('Errore:', e.message); pool.end(); });
