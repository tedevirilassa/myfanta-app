'use strict';
require('dotenv').config();
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false });

async function main() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS proposte_contratto_asta (
        id SERIAL PRIMARY KEY,
        "giocatoreId"     INT          NOT NULL REFERENCES giocatori(id),
        "userId"          INT          NOT NULL REFERENCES fantapresidenti(id),
        "fantaTeamId"     INT          NOT NULL REFERENCES fanta_teams(id),
        "auctionDate"     TIMESTAMPTZ  NOT NULL,
        offerta           DECIMAL(10,2) NOT NULL,
        stipendio         DECIMAL(10,2) NOT NULL,
        "costoTotale"     DECIMAL(10,2) NOT NULL,
        "durataContratto" INT          NOT NULL DEFAULT 1,
        categoria         TEXT         NOT NULL DEFAULT 'FuoriRosa',
        status            TEXT         NOT NULL DEFAULT 'PENDING',
        "scadenzaAt"      TIMESTAMPTZ  NOT NULL,
        "dataStipula"     TEXT         NOT NULL,
        "contrattoId"     INT,
        "createdAt"       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        "updatedAt"       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        CONSTRAINT proposte_contratto_asta_gid_adate_key UNIQUE ("giocatoreId", "auctionDate")
      );
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pca_user_status
        ON proposte_contratto_asta ("userId", status);
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pca_scadenza_status
        ON proposte_contratto_asta ("scadenzaAt", status);
    `);
    console.log('✅ Tabella proposte_contratto_asta creata con successo.');
  } catch (e) {
    console.error('❌', e.message);
  } finally {
    client.release();
    await pool.end();
  }
}

main();
