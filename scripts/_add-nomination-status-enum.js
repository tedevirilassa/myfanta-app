'use strict';
require('dotenv').config();
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false });

async function main() {
  const client = await pool.connect();
  try {
    await client.query(`ALTER TYPE "NominationStatus" ADD VALUE IF NOT EXISTS 'COMPLETED'`);
    await client.query(`ALTER TYPE "NominationStatus" ADD VALUE IF NOT EXISTS 'FAILED'`);
    console.log('✅ Enum NominationStatus aggiornato con COMPLETED e FAILED');
  } catch (e) {
    console.error('❌', e.message);
  } finally {
    client.release();
    await pool.end();
  }
}
main();
