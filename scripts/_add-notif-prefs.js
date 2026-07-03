'use strict';
require('dotenv').config();
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false });
async function main() {
  const client = await pool.connect();
  try {
    await client.query(`ALTER TABLE fantapresidenti ADD COLUMN IF NOT EXISTS "notifEmail" BOOLEAN NOT NULL DEFAULT TRUE`);
    await client.query(`ALTER TABLE fantapresidenti ADD COLUMN IF NOT EXISTS "notifBanner" BOOLEAN NOT NULL DEFAULT TRUE`);
    console.log('✅ Colonne notifEmail e notifBanner aggiunte a fantapresidenti');
  } catch (e) { console.error('❌', e.message); }
  finally { client.release(); await pool.end(); }
}
main();
