'use strict';
require('dotenv').config();
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function run() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Aggiunge il valore CONDIZIONALE all'enum (idempotente in PG 13+)
    await client.query(`ALTER TYPE "StatoRichiestaTaglio" ADD VALUE IF NOT EXISTS 'CONDIZIONALE'`);

    // commit separato: ALTER TYPE non può stare in una transazione con DDL sulle colonne
    await client.query('COMMIT');
    await client.query('BEGIN');

    // 2. trattativaId su richieste_taglio
    await client.query(`
      ALTER TABLE richieste_taglio
        ADD COLUMN IF NOT EXISTS "trattativaId" INTEGER REFERENCES trattative_mercato(id) ON DELETE SET NULL
    `);

    // 3. esuberoScadenzaAt su richieste_taglio
    await client.query(`
      ALTER TABLE richieste_taglio
        ADD COLUMN IF NOT EXISTS "esuberoScadenzaAt" TIMESTAMP(3)
    `);

    // 4. taglioContrattoId su trattative_mercato (no FK, semplice int nullable)
    await client.query(`
      ALTER TABLE trattative_mercato
        ADD COLUMN IF NOT EXISTS "taglioContrattoId" INTEGER
    `);

    await client.query('COMMIT');
    console.log('[migrate-esuberi] OK — tutte le colonne aggiunte.');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[migrate-esuberi] ERRORE:', err.message);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

run();
