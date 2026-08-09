// scripts/_add-nominations.js
// Applies the nominations schema: new enums, availability column, nominations table.
'use strict';

require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false });

async function main() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Create enums (idempotent via DO block)
    await client.query(`
      DO $$ BEGIN
        CREATE TYPE "PlayerAvailability" AS ENUM ('available', 'nominated');
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$;
    `);
    await client.query(`
      DO $$ BEGIN
        CREATE TYPE "NominationStatus" AS ENUM ('PENDING');
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$;
    `);

    // 2. Add availability column to giocatori
    await client.query(`
      ALTER TABLE giocatori
        ADD COLUMN IF NOT EXISTS availability "PlayerAvailability" NOT NULL DEFAULT 'available';
    `);

    // 3. Create nominations table
    await client.query(`
      CREATE TABLE IF NOT EXISTS nominations (
        id            SERIAL PRIMARY KEY,
        "giocatoreId" INTEGER         NOT NULL REFERENCES giocatori(id),
        "userId"      INTEGER         NOT NULL REFERENCES fantapresidenti(id),
        "auctionDate" TIMESTAMP(3)    NOT NULL,
        "createdAt"   TIMESTAMP(3)    NOT NULL DEFAULT NOW(),
        status        "NominationStatus" NOT NULL DEFAULT 'PENDING'
      );
    `);

    // 4. Index
    await client.query(`
      CREATE INDEX IF NOT EXISTS nominations_userId_auctionDate_idx
        ON nominations("userId", "auctionDate");
    `);

    await client.query('COMMIT');
    console.log('✅ Nominations schema applied successfully.');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ Error:', err.message);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

main();
