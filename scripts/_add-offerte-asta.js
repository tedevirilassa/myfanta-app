// scripts/_add-offerte-asta.js
'use strict';

require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false });

async function main() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(`
      CREATE TABLE IF NOT EXISTS offerte_asta (
        id            SERIAL PRIMARY KEY,
        "giocatoreId" INTEGER        NOT NULL REFERENCES giocatori(id),
        "userId"      INTEGER        NOT NULL REFERENCES fantapresidenti(id),
        "fantaTeamId" INTEGER        NOT NULL REFERENCES fanta_teams(id),
        importo       DECIMAL(10,2)  NOT NULL,
        "auctionDate" TIMESTAMP(3)   NOT NULL,
        "createdAt"   TIMESTAMP(3)   NOT NULL DEFAULT NOW(),
        "updatedAt"   TIMESTAMP(3)   NOT NULL DEFAULT NOW(),
        UNIQUE("giocatoreId", "userId", "auctionDate")
      );
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS offerte_asta_auctionDate_idx
        ON offerte_asta("auctionDate");
    `);

    await client.query('COMMIT');
    console.log('✅ offerte_asta table created successfully.');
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
